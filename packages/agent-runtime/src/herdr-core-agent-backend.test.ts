import { secretReferencesIn } from '@kitman/core/secret'
import { readSecretRegistry } from './secret-proxy'
import { claudeSettings, claudeTools } from './harness-adapters.test-support'
import {
  agentNetworkAllowlist,
  runnerAgentSandboxPolicy,
  type AgentSandboxNetwork,
  type RunnerStepAttempt
} from '@kitman/core'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import { toIso } from '@kitman/core/time'
import { tmpdir } from 'node:os'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, describe, expect, it, vi } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Exit from 'effect/Exit'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Predicate from 'effect/Predicate'
import * as Ref from 'effect/Ref'
import * as Result from 'effect/Result'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { SetupArchive } from '@kitman/core/kit-setup'
import * as RuntimeType from '@kitman/core/runtime-type'
import { TestClock } from 'effect/testing'
import { AgentBackend, type AgentBackendRequest, type CommandOutOfMemory } from './agent-backend'
import { kitmanTestImage } from './check-engine.test-support'
import type { AgentForgeAccess } from './agent-forge'
import { makeCheckEnvironments } from './check-environments'
import type { ContainerLabel, ContainerRun, ContainerRunner } from './docker-sandbox'
import { Engine, GiB } from './environment/engine'
import { engineFiles } from './environment/engine-files'
import { makeInMemoryEngine } from './environment/in-memory-engine.test-support'
import { makeFakeKernel } from './environment/memory-watch.test-support'
import * as stepEnvironmentModule from './environment/step-environment'
import type { StepEnvironments } from './environment/step-environment'
import { harnessAdapter } from './harness-adapters'
import {
  herdrCoreAgentBackendLayer,
  isAtWork,
  paneSettleMs,
  promptAsked,
  withMiseTrust
} from './herdr-core-agent-backend'
import { StepProcesses, stepProcessEnvironment, stepProcessesLayer } from './step-processes'
import {
  verifyQueueProxiedVariable,
  verifyQueueSocketVariable,
  verifyQueueTokenVariable,
  verifyQueueUrlVariable,
  type VerificationQueueAccess,
  type VerificationQueueGrant
} from './local-verification-queue'
import { secretFilter } from './srt-step'
import { proxiedStatus } from './proxied-request.test-support'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import { connect } from 'node:net'
import { processAlive, startDetachedGrandchild, stopProcess } from './detached-process.test-support'
import { HerdrCore } from './herdr-core-connection'
import { expectedKitFiles, instructionsBlock, loadableKitmanSkill, teamKit, workspaceKit } from './kit-setup.fixture'
import { tomlInline } from './kit-setup-materializer'
import { makeFakeHerdrCore, type FakeProgram } from './herdr-core-connection.test-support'

type FakeCore = ReturnType<typeof makeFakeHerdrCore>

const parentAttempt = (
  overrides: { status?: 'waiting' | 'completed'; leaseOwnerId?: string; agent?: boolean } = {}
): RunnerStepAttempt =>
  // SAFETY: a fixed, schema-valid claimed step attempt; the literal widens its tagged unions.
  ({
    kind: 'step_attempt',
    attempt: {
      id: 'attempt-1',
      workspaceId: 'workspace-1',
      teamId: 'team-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      runId: 'run-1',
      loopId: 'loop-1',
      stepSnapshotId: 'snapshot-1',
      stepKey: 'execute-task',
      sequence: 1,
      required: true,
      attempt: 1,
      status: overrides.status ?? 'waiting',
      inputManifest: { manifestVersion: 1, assembledAt: toIso(0), entries: [] },
      execution: { metadata: {} },
      reviewEvidence: [],
      lease: {
        ownerId: overrides.leaseOwnerId ?? 'runner-1',
        runnerReplicaId: 'replica-1',
        leaseId: 'lease-1',
        fencingToken: 'fence-1',
        capacitySlot: 'replica-1:slot:1',
        expiresAt: toIso(60_000)
      },
      createdAt: toIso(0),
      updatedAt: toIso(0)
    },
    step: {
      title: 'Execute task',
      implementation:
        overrides.agent === false
          ? { kind: 'built_in_action', action: 'write_provider_comment' }
          : { kind: 'agent', agentId: 'agent-task-executor', taskIdRef: 'task.id', runtimeKind: 'herdr' },
      inputSchemaRef: { kind: 'typebox_ref', name: 'task-execution-input' },
      outputSchemaRef: { kind: 'typebox_ref', name: 'task-execution-output' },
      allowedCapabilities: [{ capability: 'execute_agent' }],
      retryPolicy: { maxAttempts: 1, backoff: 'none' },
      timeoutPolicy: { timeoutSeconds: 900 },
      metadata: {}
    }
  }) as RunnerStepAttempt

const brief = { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Do the Task.', outputSchema: { type: 'object' } }

/** What the agent is sent once its Harness has the brief in its system prompt. */
const start = 'Your Kitman Step brief is in your system prompt. Start the work it describes.'

/** What an agent idle with no Output is told. */
const reminder = expect.stringContaining('submit your Output now')

/** The default: the agent's Output is accepted once its turn ends, as when it submits before it stops. */
const acceptedAtTurnEnd = Effect.succeed(true)

const request = (overrides: Partial<AgentBackendRequest> = {}): AgentBackendRequest => ({
  runnerId: 'runner-1',
  sharedRunner: false,
  attempt: parentAttempt(),
  workspace: { path: '/runner/worktree/task-1' },
  launch: {
    brief,
    stepCredential: 'ksa1.credential',
    apiUrl: 'https://kitman.test',
    kitmanMcp: { command: 'kitman', args: ['mcp', 'run'] },
    preflight: () => Effect.void
  },
  sandbox: { backend: 'host', policy: { ...runnerAgentSandboxPolicy(), environment: { GIT_AUTHOR_NAME: 'Kitman' } } },
  checkHosts: ['github.com'],
  settled: acceptedAtTurnEnd,
  executionTimeoutMs: 60_000,
  ...overrides
})

const withLaunch = (launch: Partial<AgentBackendRequest['launch']>, overrides: Partial<AgentBackendRequest> = {}) => {
  const base = request(overrides)

  return { ...base, launch: { ...base.launch, ...launch } }
}

const srtPolicy = (network: AgentSandboxNetwork) => ({ ...runnerAgentSandboxPolicy(), network })

const fakeVerificationQueue = () => {
  const grants: VerificationQueueGrant[] = []
  const sockets: string[] = []
  const revoked: string[] = []

  const access: VerificationQueueAccess = {
    url: 'http://127.0.0.1:43123',
    port: 43123,
    grant: grant =>
      Effect.acquireRelease(
        Effect.sync(() => {
          grants.push(grant)

          return `attempt-token-${grants.length}`
        }),
        token => Effect.sync(() => void revoked.push(token))
      ),
    serveSocket: path => Effect.sync(() => void sockets.push(path))
  }

  return { access, grants, sockets, revoked: () => [...revoked] }
}

const image = `registry.example.com/agents@sha256:${'b'.repeat(64)}`

type ContainerCall =
  | { readonly kind: 'network'; readonly name: string }
  | { readonly kind: 'run'; readonly run: ContainerRun }
  | { readonly kind: 'connect'; readonly network: string; readonly container: string; readonly alias: string }
  | { readonly kind: 'remove'; readonly label: ContainerLabel }

const fakeContainers = (options: { readonly secretProxyReached?: boolean } = {}) => {
  const calls: ContainerCall[] = []

  const containers: ContainerRunner = {
    cpuTime: () => Effect.undefined,
    createInternalNetwork: input => Effect.sync(() => void calls.push({ kind: 'network', name: input.name })),
    run: run => Effect.sync(() => void calls.push({ kind: 'run', run })),
    exec: input =>
      input.command.includes('--probe')
        ? Effect.succeed({ exitCode: options.secretProxyReached === false ? 1 : 0, output: '' })
        : Effect.die(new Error('an agent runs in its terminal, not through exec')),
    connect: input => Effect.sync(() => void calls.push({ kind: 'connect', ...input })),
    disconnect: () => Effect.void,
    removeLabelled: label => Effect.sync(() => void calls.push({ kind: 'remove', label }))
  }

  return { containers, calls }
}

const runs = (calls: readonly ContainerCall[]) => calls.flatMap(call => (call.kind === 'run' ? [call.run] : []))

const removals = (calls: readonly ContainerCall[]) =>
  calls.flatMap(call => (call.kind === 'remove' ? [call.label] : []))

/** Where Claude Code's folder trust lands in these tests, never the real home. */
const harnessHome = `${tmpdir()}/kitman-test-harness-home-${process.pid}`

afterAll(() =>
  Effect.runPromise(
    FileSystem.FileSystem.pipe(
      Effect.flatMap(fs => fs.remove(harnessHome, { recursive: true, force: true })),
      Effect.provide(BunServices.layer)
    )
  )
)

const backendLayer = (
  core: FakeCore,
  containers?: ContainerRunner,
  fileSystem?: FileSystem.FileSystem,
  stepProcesses: Layer.Layer<StepProcesses> = stepProcessesLayer.pipe(Layer.provide(BunServices.layer)),
  overrides: Partial<Parameters<typeof herdrCoreAgentBackendLayer>[0]> = {}
) => {
  const services = Layer.merge(
    BunServices.layer,
    Layer.effect(
      ChildProcessSpawner.ChildProcessSpawner,
      Effect.map(ChildProcessSpawner.ChildProcessSpawner, core.reachedThrough)
    ).pipe(Layer.provide(BunServices.layer))
  )

  return herdrCoreAgentBackendLayer({
    teardownDelayMs: 0,
    briefAckMs: 100,
    blockedGraceMs: 50,
    idleGraceMs: 30,
    outputPollMs: 10,
    memoryPollMs: 10,
    home: harnessHome,
    sandboxBackends: ['host', 'srt', 'docker'],
    srtCommand: ['/opt/srt/bin/srt'],
    srtStepCommand: ['/opt/srt/bin/srt-step'],
    secretRevocationMs: 200,
    srtBinaries: { claude: '/opt/claude/bin/claude' },
    threadBudget: Effect.succeed(3),
    ...(containers === undefined
      ? undefined
      : { docker: { containers, image, user: '1000:1000', runnerId: 'runner-1' } }),
    ...overrides
  }).pipe(
    Layer.provide(core.layer),
    Layer.provide(stepProcesses),
    Layer.provide(fileSystem === undefined ? Layer.empty : Layer.succeed(FileSystem.FileSystem, fileSystem)),
    Layer.provide(services)
  )
}

const execute = (
  core: FakeCore,
  input: AgentBackendRequest,
  containers?: ContainerRunner,
  fileSystem?: FileSystem.FileSystem,
  stepProcesses?: Layer.Layer<StepProcesses>
) =>
  AgentBackend.use(backend =>
    Effect.result(
      backend.execute(
        // Accepted from the start, the Output would end the Step while a test still inspects it.
        input.settled === acceptedAtTurnEnd ? { ...input, settled: core.turnEnded } : input
      )
    )
  ).pipe(Effect.map(Result.merge), Effect.provide(backendLayer(core, containers, fileSystem, stepProcesses)))

const executeWith = (
  core: FakeCore,
  input: AgentBackendRequest,
  overrides: Partial<Parameters<typeof herdrCoreAgentBackendLayer>[0]>
) =>
  AgentBackend.use(backend => Effect.result(backend.execute(input))).pipe(
    Effect.map(Result.merge),
    Effect.provide(backendLayer(core, undefined, undefined, undefined, overrides))
  )

const fakeCore = (program?: FakeProgram) => makeFakeHerdrCore(program)

const callsTo = (core: FakeCore, method: string) =>
  core.calls.flatMap(call => (call.method === method ? [call.params] : []))

const launched = (core: FakeCore) => callsTo(core, 'terminal.run')[0] ?? {}

const terminalArgv = (core: FakeCore) => {
  const argv = launched(core).argv

  return Array.isArray(argv) ? argv.map(String) : []
}

/** The launched argv, inside the wrapper that gives the Step a herdr-core of its own. */
const launchedArgv = (core: FakeCore) => {
  const argv = terminalArgv(core)

  return argv[0] === 'env' && argv[1]?.startsWith('HC_SESSION=') === true ? argv.slice(3) : argv
}

const environmentWrapped = (argv: readonly string[]) =>
  argv[0] === 'sh' && argv[1] === '-c' && argv[2]?.startsWith('exec env -i ') === true

const miseWrapperAt = (argv: readonly string[]) =>
  argv.findIndex((arg, at) => arg === 'sh' && argv[at + 1] === '-c' && argv[at + 2] === withMiseTrust('', [])[2])

/** The launched argv, inside the wrappers that keep an srt launch to its own environment and trust mise's config. */
const argvOf = (core: FakeCore) => {
  const argv = launchedArgv(core)
  const unwrapped = environmentWrapped(argv) ? argv.slice(4) : argv
  const mise = miseWrapperAt(unwrapped)

  return mise === -1 ? unwrapped : [...unwrapped.slice(0, mise), ...unwrapped.slice(mise + 5)]
}

/** The variable names the wrapper keeps of the terminal's environment. */
const keptNames = (core: FakeCore) => {
  const argv = launchedArgv(core)

  return environmentWrapped(argv) ? [...(argv[2] ?? '').matchAll(/\$\{(\w+)\+/g)].map(match => match[1]) : undefined
}

/** Sets or, with `undefined`, removes a variable of this process's environment, which the Runner would hand on. */
const setRunnerEnv = (name: string, value: string | undefined) => {
  if (value === undefined) Reflect.deleteProperty(process.env, name)
  // oxlint-disable-next-line effecttsgo/process-env -- the Runner reads its own environment
  else process.env[name] = value
}

// oxlint-disable-next-line effecttsgo/process-env -- as above
const runnerEnv = (name: string) => process.env[name]

/** This process's whole environment, as the Runner reads it. */
const runnerEnvironment = (): Record<string, string> =>
  Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined))

/** The variables a host can be signed in to Claude by, as Claude Code's login secrets name them. */
const claudeLoginNames = harnessAdapter('claude')?.loginSecrets ?? []

const sentTexts = (core: FakeCore) => callsTo(core, 'terminal.send').map(params => params.text)

/**
 * The test's TestClock, telling when the next sleep of a given length starts and how it ends, so a test adjusts the
 * clock only once the backend waits on it.
 */
const sleepWatchingClock = TestClock.testClockWith(testClock =>
  Effect.sync(() => {
    const watches: { readonly millis: number; readonly sleep: SleepWatch }[] = []

    const clock: Clock.Clock = {
      ...testClock,
      sleep: duration =>
        Effect.suspend(() => {
          const watch = watches.find(candidate => candidate.millis === Duration.toMillis(duration))

          if (watch === undefined) return testClock.sleep(duration)

          watches.splice(watches.indexOf(watch), 1)

          const { sleep } = watch

          return Effect.andThen(Deferred.succeed(sleep.started, undefined), testClock.sleep(duration)).pipe(
            Effect.onExit(exit => Effect.sync(() => (sleep.outcome = Exit.isSuccess(exit) ? 'elapsed' : 'cut_short')))
          )
        })
    }

    return {
      clock,
      next: (millis: number) => {
        const sleep: SleepWatch = { started: Deferred.makeUnsafe<void>(), outcome: undefined }

        watches.push({ millis, sleep })

        return sleep
      }
    }
  })
)

type SleepWatch = {
  readonly started: Deferred.Deferred<void>
  outcome: 'elapsed' | 'cut_short' | undefined
}

const stops = (core: FakeCore) =>
  core.calls.flatMap(call =>
    ['terminal.interrupt', 'terminal.kill', 'terminal.rm'].includes(call.method) ? [call.method] : []
  )

/** The terminals the core still holds for the attempt, finished or not, as any client lists them. */
const attemptTerminals = (core: FakeCore) =>
  HerdrCore.use(herdr =>
    Effect.flatMap(herdr.connect, connection =>
      connection.list({ labels: { 'kitman.attempt': 'attempt-1' }, all: true })
    )
  ).pipe(Effect.scoped, Effect.provide(core.layer))

type FixtureKit = typeof teamKit

const kitmanLoops: FixtureKit = {
  name: '@kitman-sh/software-engineering',
  version: '0.4.0',
  archive: {
    setup: {
      skills: [{ name: 'kitman', policy: 'recommended', source: { kind: 'local_path', path: 'skills/kitman' } }]
    },
    files: { 'skills/kitman/SKILL.md': { utf8: '---\nname: kitman\ndescription: Use Kitman.\n---\n\nUse Kitman.\n' } }
  }
}

const absentCommandKit: FixtureKit = {
  name: '@fixture/absent-command',
  version: '1.0.0',
  archive: {
    setup: {
      mcpServers: [
        {
          name: 'ghost',
          policy: 'recommended',
          transport: { kind: 'stdio', command: 'kitman-fixture-absent-mcp', args: ['--stdio'] }
        }
      ]
    },
    files: {}
  }
}

const guardKit: FixtureKit = {
  name: '@fixture/guard',
  version: '1.0.0',
  archive: {
    setup: {
      hooks: [
        {
          name: 'block-secrets',
          event: 'PreToolUse',
          policy: 'required',
          command: 'guard',
          args: ['--deny', "it's secret"],
          timeoutMs: 1500
        }
      ],
      permissions: [{ key: 'allow', policy: 'required', value: ['Bash(git status)'] }],
      harnessSettings: [{ harness: 'claude-code', key: 'theme', policy: 'recommended', value: 'dark' }]
    },
    files: {}
  }
}

/** A digest per fixture Kit, which the fake setup fetch serves its archive under. */
const fixtureDigest = (kit: FixtureKit) =>
  ({
    '@fixture/team-kit': 'a',
    '@fixture/workspace-kit': 'b',
    '@kitman-sh/software-engineering': 'c',
    '@fixture/absent-command': 'd',
    '@fixture/guard': 'f'
  })[kit.name]?.repeat(64) ?? 'e'.repeat(64)

/** A brief naming these Kits, whose Agent lists every skill they have unless `listedSkills` says otherwise. */
const kitBrief = (
  harness: string,
  kits: readonly FixtureKit[],
  extra: { toolless?: true; listedSkills?: readonly string[] } = {}
) => ({
  ...brief,
  listedSkills: kits.flatMap(kit => (kit.archive.setup.skills ?? []).map(skill => skill.name)),
  ...extra,
  harness,
  kits: kits.map(kit => ({ name: kit.name, version: kit.version, setupDigest: fixtureDigest(kit) }))
})

const fixtureKits = [teamKit, workspaceKit, kitmanLoops, absentCommandKit, guardKit]

const encodeSetupArchive = Schema.encodeEffect(Schema.fromJsonString(SetupArchive))

const setupArchive = (digest: string) => {
  const kit = fixtureKits.find(candidate => fixtureDigest(candidate) === digest)

  return kit === undefined
    ? Effect.fail(new TestFailure({ message: `no setup archive ${digest}` }))
    : encodeSetupArchive(kit.archive).pipe(Effect.orDie)
}

const escapingKit: FixtureKit = {
  name: '@fixture/escaping',
  version: '1.0.0',
  archive: {
    setup: {
      skills: [{ name: 'shout', policy: 'required', source: { kind: 'local_path', path: 'skills/shout' } }]
    },
    files: { 'skills/shout/SKILL.md': { utf8: '# Shout' }, 'skills/shout/../../../../auth.json': { utf8: '{}' } }
  }
}

const linearToken = 'lin_api_fixture_secret_value'

const kitLaunch = (harness: string, kits: readonly FixtureKit[] = [teamKit, workspaceKit]) =>
  withLaunch({
    brief: kitBrief(harness, kits),
    secrets: { LINEAR_TOKEN: linearToken },
    secretDestinations: { LINEAR_TOKEN: { scope: 'team', hosts: ['mcp.linear.app'], version: 'v1' } },
    setupArchive
  })

/** Runs an attempt whose Harness config directory is `home`, a directory the test reads afterwards. */
const runInHome = (home: string, input: AgentBackendRequest, core: FakeCore = fakeCore()) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* execute(core, input, undefined, {
      ...fs,
      makeTempDirectory: options =>
        options?.prefix === 'kitman-harness-' ? Effect.succeed(home) : fs.makeTempDirectory(options),
      remove: (path, options) => (path === home ? Effect.void : fs.remove(path, options))
    })
  })

const testHome = Effect.flatMap(FileSystem.FileSystem, fs =>
  fs.makeTempDirectoryScoped({ prefix: 'kitman-test-home-' })
)

/** Every file under `home`, by path relative to it. */
const homeFiles = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files: Record<string, Uint8Array> = {}

    // The Step brief and Claude Code's plugins root are not Kit setup; the launch tests check them.
    for (const entry of yield* fs.readDirectory(home, { recursive: true }))
      if (
        entry !== 'kitman-brief.md' &&
        !entry.startsWith('claude-plugins/') &&
        (yield* fs.stat(`${home}/${entry}`)).type === 'File'
      )
        files[entry] = new Uint8Array(yield* fs.readFile(`${home}/${entry}`))

    return files
  })

const asBytes = (files: Readonly<Record<string, string | Uint8Array>>) =>
  Object.fromEntries(
    Object.entries(files).map(([path, content]) => [
      path,
      Predicate.isUint8Array(content) ? content : new TextEncoder().encode(content)
    ])
  )

/** The Harness's arguments, after its binary, as the host backend runs it. */
const harnessArgs = (core: FakeCore) => argvOf(core).slice(1)

const terminalEnv = (core: FakeCore) => {
  const env = launched(core).env

  return RuntimeType.isJsonObject(env) ? env : undefined
}

const capturingLogs = (logged: unknown[]) =>
  Effect.provideService(Logger.CurrentLoggers, new Set([Logger.make(({ message }) => void logged.push(message))]))

describe('herdr-core Agent Backend', () => {
  it.live('gives the Harness its brief once it is ready, and settles once its Output is submitted', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      expect(yield* execute(core, request())).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start])
      expect(stops(core)).toEqual(['terminal.interrupt', 'terminal.rm'])
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  )

  it.live('delivers a steer during the live Session, and reports one the Session ended before reaching as failed', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const reports: { readonly messageId: string; readonly delivered: boolean }[] = []
      const notes = [{ messageId: 'message-1', text: 'Keep the public API unchanged' }]

      const attempt = yield* Effect.forkChild(
        execute(
          core,
          request({
            steering: {
              next: Effect.suspend(() => {
                const note = notes.shift()

                return note === undefined ? Effect.never : Effect.succeed(note)
              }),
              undelivered: Effect.succeed([{ messageId: 'message-2', text: 'Too late' }]),
              report: (note, delivered) =>
                Effect.sync(() => void reports.push({ messageId: note.messageId, delivered }))
            }
          })
        )
      )

      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, 'Keep the public API unchanged'])
      expect(reports).toEqual([
        { messageId: 'message-1', delivered: true },
        { messageId: 'message-2', delivered: false }
      ])
    })
  )

  it.live('tells the agent that the kernel ended commands of its for memory, once for those that end together', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const ended = [0, 1, 3]
      let lastAt = 0
      let endedLater = false
      const logged: unknown[] = []

      const stepProcesses = Layer.succeed(
        StepProcesses,
        StepProcesses.of({
          scoped: true,
          contain: (_runnerId, _attemptId, argv) => Effect.succeed(argv),
          dockerEnvironment: () => Effect.succeed({}),
          reapAttempt: () => Effect.succeed([]),
          reapRunner: () => Effect.succeed([]),
          attemptRunning: () => Effect.succeed(false),
          watchCommands: () => () => Effect.succeed(false),
          watchMemory: () =>
            Effect.succeed({
              limitBytes: 6.4 * 1024 ** 3,
              ended: Effect.map(Clock.currentTimeMillis, now => {
                const together = ended.shift()

                if (together !== undefined) {
                  lastAt = now

                  return together
                }

                if (endedLater || now - lastAt < 1_500) return 0
                endedLater = true

                return 2
              })
            }),
          problems: Effect.succeed([])
        })
      )

      const attempt = yield* Effect.forkChild(
        AgentBackend.use(backend =>
          Effect.result(backend.execute(request({ settled: Effect.sync(() => endedLater && told()) })))
        ).pipe(
          Effect.map(Result.merge),
          Effect.provide(backendLayer(core, undefined, undefined, stepProcesses, { memoryBurstMs: 1_000 })),
          capturingLogs(logged)
        )
      )

      const told = () => sentTexts(core).length > 2

      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([
        start,
        expect.stringContaining('6.4 GiB together'),
        expect.stringContaining('6.4 GiB together')
      ])
      expect(logged).toContainEqual(['agent_command_out_of_memory', expect.objectContaining({ ended: 3 })])
    })
  )

  it.live('fails an agent that stays idle past its reminders, and reports blocked when it stops for input', () =>
    Effect.gen(function* () {
      const idle = fakeCore()

      expect(yield* execute(idle, request({ settled: Effect.succeed(false) }))).toEqual({
        status: 'failed',
        reason: 'output_missing',
        summary: 'The agent finished without submitting its Output.'
      })
      expect(sentTexts(idle)).toEqual([start, reminder, reminder])

      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  it.live('ends the attempt of a Harness that stops in its error state and goes idle, with no Step timeout', () =>
    Effect.gen(function* () {
      // As Pi on a usage limit: its terminal goes to `error` without a turn ending, and nothing more happens.
      const core = fakeCore({ quietSend: true })
      const { executionTimeoutMs: _, ...unlimited } = request({ settled: Effect.succeed(false) })
      const attempt = yield* Effect.forkChild(execute(core, unlimited))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'error')

      const ended = yield* Fiber.join(attempt).pipe(Effect.timeoutOption('3 seconds'))

      if (Option.isNone(ended)) yield* Fiber.interrupt(attempt)

      expect(Option.getOrUndefined(ended)).toMatchObject({
        status: 'failed',
        reason: 'harness_error',
        summary: expect.stringContaining('The Harness stopped in its error state before it submitted its Output.')
      })
    })
  )

  /** What the failure summary quotes of `screen` once the Harness stops in its error state on it. */
  const quotedOnError = (screen: string, launch: Partial<AgentBackendRequest['launch']> = {}) =>
    Effect.gen(function* () {
      const core = fakeCore({ quietSend: true, screen })
      const attempt = yield* Effect.forkChild(execute(core, withLaunch(launch, { settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'error')
      const ran = yield* Fiber.join(attempt)

      expect(ran).toMatchObject({ status: 'failed', reason: 'harness_error' })

      return ('summary' in ran ? ran.summary : '').split('Its screen ended: ')[1] ?? ''
    })

  const divider = '─'.repeat(200)

  it.live('quotes the error a Harness in its error state shows above its prompt, not the frame below it', () =>
    Effect.gen(function* () {
      const quota = 'Error: Individual quota reached. Please upgrade your subscription to increase your limits.'

      const screen = ['  Reviewing the change…', `  ${quota}`, '', divider, ' > ', divider, '', '', divider]
        .map(row => row.padEnd(200))
        .join('\n')

      expect(yield* quotedOnError(screen)).toBe(`Reviewing the change…\n  ${quota}\n >`)
    })
  )

  it.live('quotes the last rows of a long screen in its error state, cutting only the first', () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 12 }, (_, n) => `row ${n} ${'x'.repeat(90)}`)
      const said = yield* quotedOnError(rows.join('\n'))
      const [first = '', ...whole] = said.split('\n')

      expect(whole).toEqual(rows.slice(-6))
      expect(first).toMatch(/^row 5 x*…$/)
      expect(said).toHaveLength(600)
    })
  )

  it.live('quotes the start of an error longer than the summary has room for', () =>
    Effect.gen(function* () {
      const error = `Error: ${'{"code":429,"reason":"exhausted"} '.repeat(21)}`
      const said = yield* quotedOnError([error, divider, ' > ', divider].join('\n'))

      expect(said).toBe(`${error.slice(0, 596)}…\n >`)
      expect(yield* quotedOnError(error)).toBe(`${error.slice(0, 599)}…`)
    })
  )

  it.live('leaves no part of a Secret or of a credential in a URL where it cuts a row', () =>
    Effect.gen(function* () {
      const lead = `Error: ${'x'.repeat(570)} `
      const key = 'correct-horse-battery-staple-planted'

      const launch = {
        secrets: { DEPLOY_KEY: key },
        secretDestinations: { DEPLOY_KEY: { scope: 'team' as const, hosts: ['deploy.example.com'], version: 'v1' } }
      }

      const secret = yield* quotedOnError(`${lead}${key} was refused by the server`, launch)
      const url = yield* quotedOnError(`${lead}https://planted:hunter2-planted@example.com/repo was refused`)

      expect(secret).toBe(`${lead}[Secret DEPLOY_KEY] w…`)
      expect(url).toContain('[REDACTED:url]')
      expect(url).not.toContain('planted')
    })
  )

  it.live('spends no room on the gaps in a footer below the error', () =>
    Effect.gen(function* () {
      const error = 'Error: Individual quota reached.'
      const footer = `? for shortcuts${' '.repeat(170)}Gemini 4 Neon`

      expect(yield* quotedOnError([error, footer, footer, footer, footer].join('\n'))).toContain(error)
    })
  )

  it.live('settles within the idle grace once its Output is accepted, though the Harness stays working', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const logged: unknown[] = []
      const { executionTimeoutMs: _, ...unlimited } = request({ settled: Ref.get(submitted) })
      const attempt = yield* Effect.forkChild(execute(core, unlimited).pipe(capturingLogs(logged)))

      yield* core.answered('terminal.send')
      yield* Ref.set(submitted, true)

      const ended = yield* Fiber.join(attempt).pipe(Effect.timeoutOption('3 seconds'))

      if (Option.isNone(ended)) yield* Fiber.interrupt(attempt)

      expect(Option.getOrUndefined(ended)).toEqual({ status: 'settled' })
      expect(logged.flat()).toContainEqual(
        expect.objectContaining({ attempt: 'attempt-1', signal: 'output_submitted', status: 'settled' })
      )
    })
  )

  it.live('settles on an accepted Output though checking it fails after, while the Harness stays working', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const checks = yield* Ref.make<'before' | 'accepted' | 'failing'>('before')

      const settled = Effect.gen(function* () {
        const state = yield* Ref.get(checks)

        if (state === 'failing') return yield* new TestFailure({ message: 'The heartbeat failed' })

        if (state === 'before') return false

        yield* Ref.set(checks, 'failing')

        return true
      })

      const { executionTimeoutMs: _, ...unlimited } = request({ settled })
      const attempt = yield* Effect.forkChild(execute(core, unlimited))

      yield* core.answered('terminal.send')
      yield* Ref.set(checks, 'accepted')

      const ended = yield* Fiber.join(attempt).pipe(Effect.timeoutOption('3 seconds'))

      if (Option.isNone(ended)) yield* Fiber.interrupt(attempt)

      expect(Option.getOrUndefined(ended)).toEqual({ status: 'settled' })
    })
  )

  it.live('settles when the terminal ends inside the grace after acceptance and checking it then fails', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const checks = yield* Ref.make<'before' | 'accepted' | 'failing'>('before')
      const seenAccepted = yield* Deferred.make<void>()

      const settled = Effect.gen(function* () {
        const state = yield* Ref.get(checks)

        if (state === 'failing') return yield* new TestFailure({ message: 'The heartbeat failed' })

        if (state === 'before') return false

        yield* Ref.set(checks, 'failing')
        yield* Deferred.succeed(seenAccepted, undefined)

        return true
      })

      const { executionTimeoutMs: _, ...unlimited } = request({ settled })
      const logged: unknown[] = []

      const attempt = yield* Effect.forkChild(
        AgentBackend.use(backend => backend.execute(unlimited)).pipe(
          Effect.provide(backendLayer(core, undefined, undefined, undefined, { idleGraceMs: 60_000 })),
          capturingLogs(logged)
        )
      )

      yield* core.answered('terminal.send')
      yield* Ref.set(checks, 'accepted')
      yield* Deferred.await(seenAccepted)
      yield* core.exit('t1')

      const ended = yield* Fiber.join(attempt).pipe(Effect.timeoutOption('3 seconds'))

      if (Option.isNone(ended)) yield* Fiber.interrupt(attempt)

      expect(Option.getOrUndefined(ended)).toEqual({ status: 'settled' })
      expect(logged.flat()).toContainEqual(expect.objectContaining({ signal: 'terminal_ended', status: 'settled' }))
    })
  )

  it.live('says the Harness started only once it reports a status, not when its terminal starts', () =>
    Effect.gen(function* () {
      let started = 0
      const launchedOnce = Effect.sync(() => void started++)
      const reporting = fakeCore()

      yield* execute(reporting, request({ launched: launchedOnce }))
      expect(started).toBe(1)

      const silent = fakeCore({ silent: true })

      const attempt = yield* Effect.forkChild(
        execute(silent, request({ settled: Effect.succeed(false), launched: launchedOnce }))
      )

      yield* silent.answered('terminal.run')
      yield* silent.exit('t1')
      yield* Fiber.join(attempt)

      expect(started).toBe(1)
    })
  )

  it.live('logs the terminal ending before the Harness was ready as what ended its Step', () =>
    Effect.gen(function* () {
      const core = fakeCore({ silent: true })
      const logged: unknown[] = []

      const attempt = yield* Effect.forkChild(
        execute(core, request({ settled: Effect.succeed(false) })).pipe(capturingLogs(logged))
      )

      yield* core.answered('terminal.run')
      yield* core.exit('t1')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'output_missing' })
      expect(sentTexts(core)).toEqual([])
      expect(logged.flat()).toContainEqual(expect.objectContaining({ signal: 'terminal_ended', status: 'failed' }))
    })
  )

  it.live('lets an agent still working after its Output is accepted end its turn inside the grace', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const logged: unknown[] = []

      const attempt = yield* Effect.forkChild(
        execute(core, request({ settled: Ref.get(submitted) })).pipe(capturingLogs(logged))
      )

      yield* core.answered('terminal.send')
      yield* Ref.set(submitted, true)
      yield* Effect.sleep('5 millis')

      expect(stops(core)).toEqual([])

      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(logged.flat()).toContainEqual(expect.objectContaining({ signal: 'turn_ended', status: 'settled' }))
    })
  )

  it.live('logs the signal that ended a Step that failed', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const logged: unknown[] = []

      const attempt = yield* Effect.forkChild(
        execute(core, request({ settled: Effect.succeed(false) })).pipe(capturingLogs(logged))
      )

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
      expect(logged.flat()).toContainEqual(expect.objectContaining({ signal: 'blocked', status: 'blocked' }))
    })
  )

  it.live('lets a Harness that leaves its error state within the grace go on, and settles on its Output', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'error')
      yield* core.report('t1', 'working')
      yield* Effect.sleep('50 millis')
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
    })
  )

  it.live('lets an agent that ends its turn to wait go on when it wakes, and settles on the Output it submits', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* Effect.sleep('10 millis')
      yield* core.report('t1', 'working')
      yield* Effect.sleep('50 millis')
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start])
    })
  )

  it.live('settles on an Output a reminded agent submits', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder])
    })
  )

  it.live('settles on an Output that arrives during an idle grace with no sign from the Harness', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* Effect.sleep('10 millis')
      yield* Ref.set(submitted, true)

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start])
    })
  )

  it.live('reminds an agent again after it wakes by itself with its reminders spent, and settles on its Output', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')
      yield* Effect.sleep('10 millis')
      yield* core.report('t1', 'working')
      yield* Effect.sleep('50 millis')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 4)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder, reminder])
    })
  )

  it.live('reminds an agent again after its reply to a reminder goes blocked and it works on a later turn', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'blocked')
      yield* Effect.sleep('10 millis')
      yield* core.report('t1', 'working')
      yield* Effect.sleep('100 millis')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 4)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder, reminder])
    })
  )

  it.live('reminds an agent again after it wakes straight into blocked with its reminders spent', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')
      yield* Effect.sleep('10 millis')
      yield* core.report('t1', 'blocked')
      yield* Effect.sleep('10 millis')
      yield* core.report('t1', 'working')
      yield* Effect.sleep('50 millis')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 4)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder, reminder])
    })
  )

  it.live('fails an agent that wakes by itself and then stays idle past its reminders', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.report('t1', 'working')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'output_missing' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder])
    })
  )

  it.effect('leaves a working agent running however long it takes when its Step sets no timeout', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const { executionTimeoutMs: _, ...unlimited } = request({ settled: Effect.succeed(false) })

      const attempt = yield* Effect.forkChild(
        AgentBackend.use(backend => backend.execute(unlimited)).pipe(
          Effect.provide(backendLayer(core, undefined, undefined, undefined, { outputPollMs: 3_600_000 }))
        )
      )

      yield* core.answered('terminal.send')

      // The backend reaches its wait through real file work, and a jump made before a timer exists passes it by.
      for (let hour = 0; hour < 48; hour++) {
        yield* TestClock.withLive(Effect.sleep('5 millis'))
        yield* TestClock.adjust('1 hour')
      }

      expect(attempt.pollUnsafe()).toBeUndefined()
      yield* Fiber.interrupt(attempt)
    })
  )

  it.live('settles on an Output recorded during an idle grace that the Step timeout cuts short', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const reads = yield* Ref.make(0)
      const settled = Ref.updateAndGet(reads, count => count + 1).pipe(Effect.map(count => count > 1))
      const attempt = yield* Effect.forkChild(execute(core, request({ settled, executionTimeoutMs: 20 })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
    })
  )

  it.live('does not fail an agent that woke while the core restarted during its last idle grace', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')
      yield* core.restart
      yield* core.report('t1', 'working')
      yield* Effect.sleep('400 millis')
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder])
    })
  )

  it.live('reminds an agent again after a whole wake falls in a core restart', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')
      yield* core.restart
      yield* core.report('t1', 'working')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 4)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder, reminder])
    })
  )

  it.live('reminds an agent again after a whole wake is seen only in a missed snapshot', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const submitted = yield* Ref.make(false)
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Ref.get(submitted) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'done')
      yield* core.behind(Effect.andThen(core.report('t1', 'working'), core.report('t1', 'done')))
      yield* core.answered('terminal.send', 4)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder, reminder])
    })
  )

  it.live('takes a reply to a reminder for no wake when the next reminder was refused', () =>
    Effect.gen(function* () {
      const core = fakeCore({ quietSend: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'working')
      yield* core.report('t1', 'done')
      yield* core.answered('terminal.send', 2)
      yield* core.refuse('terminal.send', 'unavailable')
      yield* core.answered('terminal.send', 3)
      yield* core.report('t1', 'working')
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'output_missing' })
      expect(sentTexts(core)).toEqual([start, reminder, reminder])
    })
  )

  it.live('fails an agent whose reminders never reach it, within its idle graces, and logs them as not sent', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const logged: unknown[] = []

      const attempt = yield* Effect.forkChild(
        execute(core, request({ settled: Effect.succeed(false) })).pipe(capturingLogs(logged))
      )

      yield* core.answered('terminal.send')
      yield* core.refuse('terminal.send', 'unavailable')
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'output_missing' })
      expect(logged.flat()).toContain('agent_idle_reminder_failed')
      expect(logged.flat()).not.toContain('agent_idle_reminded')
    })
  )

  it.live('reports blocked when an idle agent stops for input', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  it.live('fails with the Step timeout when an agent keeps working past it after an idle turn', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })

      const attempt = yield* Effect.forkChild(
        execute(core, request({ settled: Effect.succeed(false), executionTimeoutMs: 100 }))
      )

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'done')
      yield* core.report('t1', 'working')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'timeout' })
    })
  )

  it.live("goes on past the Step timeout while the Step's clock stands still, and fails once it is out of time", () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const outOfTime = yield* Ref.make(false)
      const asked = yield* Ref.make(0)

      const attempt = yield* Effect.forkChild(
        execute(
          core,
          request({
            settled: Effect.succeed(false),
            executionTimeoutMs: 20,
            outOfTime: Effect.andThen(
              Ref.update(asked, count => count + 1),
              Ref.get(outOfTime)
            )
          })
        )
      )

      yield* core.answered('terminal.send')
      yield* Ref.get(asked).pipe(Effect.repeat({ until: count => count >= 2, schedule: Schedule.spaced('5 millis') }))
      expect(attempt.pollUnsafe()).toBeUndefined()

      yield* Ref.set(outOfTime, true)
      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'timeout' })
    })
  )

  it.live('ends the Step at its timeout though a command its agent started never ends, and stops that command', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const input = request({ settled: Effect.succeed(false), executionTimeoutMs: 1_000 })
      const pid = yield* startDetachedGrandchild(stepProcessEnvironment(input.runnerId, input.attempt.attempt.id))

      yield* Effect.addFinalizer(() => Effect.sync(() => stopProcess(pid)))
      expect(processAlive(pid)).toBe(true)

      expect(yield* execute(core, input)).toMatchObject({ status: 'failed', reason: 'timeout' })
      expect(processAlive(pid)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('launches the harness without web search when a policy blocks it for the Step, and with it otherwise', () =>
    Effect.gen(function* () {
      const argvWith = (launch: Partial<AgentBackendRequest['launch']>) =>
        Effect.gen(function* () {
          const core = fakeCore()
          yield* execute(core, withLaunch({ brief: { ...brief, harness: 'codex' }, ...launch }))

          return argvOf(core)
        })

      expect(yield* argvWith({ policies: { webSearch: { level: 'team' } } })).toContain('web_search="disabled"')
      expect(yield* argvWith({ policies: {} })).not.toContain('web_search="disabled"')
      expect(yield* argvWith({})).not.toContain('web_search="disabled"')
    })
  )

  it.live(
    "launches the harness row's permissions, model, effort and Kitman MCP, and resumes a restored claude session",
    () =>
      Effect.gen(function* () {
        const fresh = fakeCore()

        yield* execute(fresh, withLaunch({ brief: { ...brief, harness: 'claude', model: 'opus', effort: 'xhigh' } }))

        expect(argvOf(fresh)).toEqual([
          'claude',
          '--setting-sources',
          'project,local',
          '--settings',
          claudeSettings,
          '--no-chrome',
          '--dangerously-skip-permissions',
          '--tools',
          claudeTools,
          '--strict-mcp-config',
          '--model',
          'opus',
          '--mcp-config',
          '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"]}}}',
          '--append-system-prompt-file',
          expect.stringMatching(/\/kitman-brief\.md$/u),
          '--effort',
          'xhigh'
        ])

        const resumed = fakeCore()
        const transcript = '/home/runner/.claude/projects/-runner-worktree-task-1/s-1.jsonl'

        yield* execute(
          resumed,
          withLaunch({
            brief: { ...brief, harness: 'claude' },
            session: { id: 's-1', transcript, workspaceRestored: true }
          })
        )

        expect(argvOf(resumed).slice(0, 3)).toEqual(['claude', '--resume', transcript])
        expect(sentTexts(resumed)).toEqual([expect.stringContaining('Continue where you left off')])

        const checkpointed = fakeCore()

        yield* execute(
          checkpointed,
          withLaunch({ brief: { ...brief, harness: 'claude' }, session: { id: 's-2', workspaceRestored: true } })
        )

        expect(argvOf(checkpointed).slice(0, 3)).toEqual(['claude', '--session-id', 's-2'])
      })
  )

  it.live(
    "trusts the workspace in Claude Code's config, keeping what was there, so no trust prompt holds the launch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const config = `${harnessHome}/.claude.json`

        yield* fs.makeDirectory(harnessHome, { recursive: true })
        yield* fs.writeFileString(
          config,
          '{"oauthAccount":{"emailAddress":"a@example.com"},"projects":{"/elsewhere":{"x":1}}}'
        )
        yield* execute(fakeCore(), withLaunch({ brief: { ...brief, harness: 'claude' } }))

        const written = decodeJsonStringSync(yield* fs.readFileString(config))

        expect(written).toMatchObject({
          oauthAccount: { emailAddress: 'a@example.com' },
          projects: { '/elsewhere': { x: 1 } }
        })
        expect(Object.values(RuntimeType.isJsonObject(written) ? (written.projects ?? {}) : {})).toContainEqual({
          hasTrustDialogAccepted: true
        })
      }).pipe(Effect.provide(BunServices.layer))
  )

  const trustedProjects = (launch: Partial<AgentBackendRequest['launch']>, configDir: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* execute(fakeCore(), withLaunch({ ...launch, session: { id: 's-1', configDir, workspaceRestored: false } }))

      const written = decodeJsonStringSync(yield* fs.readFileString(`${harnessHome}/.claude.json`))

      return RuntimeType.isJsonObject(written) && RuntimeType.isJsonObject(written.projects) ? written.projects : {}
    })

  it.live("trusts the attempt's config directory, which Claude Code is given with --add-dir, not its parent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const projects = yield* trustedProjects({ brief: kitBrief('claude', [kitmanLoops]), setupArchive }, configDir)

      expect(projects[configDir]).toEqual({ hasTrustDialogAccepted: true })
      expect(projects).not.toHaveProperty(tmpdir())
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves the config directory untrusted when Claude Code is not given it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const projects = yield* trustedProjects({ brief: { ...brief, harness: 'claude' } }, configDir)

      expect(projects).not.toHaveProperty(configDir)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'fails a Claude launch whose workspace trust it cannot record, rather than leave it on the trust prompt',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const core = fakeCore()

        yield* fs.makeDirectory(harnessHome, { recursive: true })
        yield* fs.writeFileString(`${harnessHome}/.claude.json`, '[]')

        const result = yield* execute(core, withLaunch({ brief: { ...brief, harness: 'claude' } }))

        yield* fs.remove(`${harnessHome}/.claude.json`)

        expect(result).toMatchObject({
          status: 'failed',
          reason: 'harness_launch_failed',
          summary: expect.stringContaining('Claude Code would wait on its folder trust prompt')
        })
        expect(callsTo(core, 'terminal.run')).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live(
    'writes no Output file, the brief only into the config directory, and an MCP config without the credential',
    () =>
      Effect.gen(function* () {
        const written = yield* Ref.make<string[]>([])
        const fs = yield* FileSystem.FileSystem
        const core = fakeCore()

        yield* execute(core, request(), undefined, {
          ...fs,
          writeFileString: (path, content) => Ref.update(written, files => [...files, `${path}\n${content}`])
        })

        // Kitman's own skill is written beside them.
        const files = (yield* Ref.get(written)).filter(file => !file.includes('/kitman-skills/kitman/'))

        const [mcpConfig, briefFile] = files

        expect(files).toHaveLength(3)
        expect(mcpConfig).toContain('/agent/mcp.json')
        expect(mcpConfig).toContain('${KITMAN_STEP_CREDENTIAL}')
        expect(mcpConfig).not.toContain('ksa1.credential')
        expect(mcpConfig).not.toContain('Do the Task.')
        expect(briefFile).toMatch(/\/kitman-brief\.md\nDo the Task\.$/u)
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live.each([
    {
      name: 'a skill file outside the config directory',
      request: withLaunch({
        brief: kitBrief('pi', [escapingKit]),
        setupArchive: () => encodeSetupArchive(escapingKit.archive).pipe(Effect.orDie)
      }),
      reason: 'harness_config_unwritable'
    },
    {
      name: 'an unreachable Kitman MCP',
      request: withLaunch({ preflight: () => Effect.fail(new TestFailure({ message: 'down' })) }),
      reason: 'kitman_mcp_unreachable'
    },
    {
      name: 'a tool-less agent on a harness that cannot drop its tools',
      request: withLaunch({ brief: { ...brief, harness: 'codex', toolless: true } }),
      reason: 'harness_not_toolless'
    },
    {
      name: 'a harness without an adapter row',
      request: withLaunch({ brief: { ...brief, harness: 'unknown-cli' } }),
      reason: 'harness_unsupported'
    },
    {
      name: 'an srt Agent that opens the network',
      request: request({ sandbox: { backend: 'srt', policy: srtPolicy('open') } }),
      reason: 'sandbox_network_unsupported'
    },
    {
      name: 'an Agent in `vm` on a Runner that has no Environments for agents',
      request: request({ sandbox: { backend: 'vm', policy: srtPolicy({ hosts: [] }) } }),
      reason: 'sandbox_unavailable'
    },
    {
      name: 'an unadvertised SandboxBackend',
      request: request({ sandbox: { backend: 'docker', policy: runnerAgentSandboxPolicy() } }),
      reason: 'sandbox_unavailable'
    },
    { name: 'host on a shared Runner', request: request({ sharedRunner: true }), reason: 'sandbox_required' },
    {
      name: 'a Step that is not an agent',
      request: request({ attempt: parentAttempt({ agent: false }) }),
      reason: 'step_not_agent'
    },
    {
      name: 'an attempt that is not claimable',
      request: request({ attempt: parentAttempt({ status: 'completed' }) }),
      reason: 'attempt_not_claimable'
    },
    {
      name: "another Runner's attempt",
      request: request({ attempt: parentAttempt({ leaseOwnerId: 'runner-other' }) }),
      reason: 'lease_owner_mismatch'
    }
  ])('refuses $name before any terminal starts', ({ request: input, reason }) =>
    Effect.gen(function* () {
      const core = fakeCore()

      expect(yield* execute(core, input)).toMatchObject({ reason })
      expect(callsTo(core, 'terminal.run')).toEqual([])
    })
  )

  it.live(
    'runs the terminal in the worktree, outside any parent, labelled for the attempt, its credential in env alone',
    () =>
      Effect.gen(function* () {
        const personal = fakeCore()

        yield* execute(personal, request())

        expect(launched(personal)).toMatchObject({
          cwd: '/runner/worktree/task-1',
          no_parent: true,
          env: { KITMAN_STEP_CREDENTIAL: 'ksa1.credential', GIT_AUTHOR_NAME: 'Kitman' }
        })
        expect(launched(personal).labels).toEqual({
          'kitman.runner': 'runner-1',
          'kitman.run': 'run-1',
          'kitman.attempt': 'attempt-1',
          'herdr.space': 'kitman-run-1',
          'herdr.tab': 'execute-task-attempt-1'
        })

        const { env: _env, ...rest } = launched(personal)

        expect(encodeUnknownJsonStringSync(rest)).not.toContain('ksa1.credential')

        const shared = fakeCore()

        yield* execute(
          shared,
          request({ sharedRunner: true, sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } })
        )

        expect(launched(shared).labels).toEqual({
          'kitman.runner': 'runner-1',
          'kitman.run': 'run-1',
          'kitman.attempt': 'attempt-1'
        })
      })
  )

  it.live(
    'in srt, runs srt with the attempt’s settings file around the Harness argv, with only its own environment',
    () =>
      Effect.gen(function* () {
        const core = fakeCore({ holdsTurn: true })
        const fs = yield* FileSystem.FileSystem

        yield* Effect.acquireRelease(
          Effect.sync(() => setRunnerEnv('RUNNER_ONLY_TOKEN', 'runner-secret')),
          () => Effect.sync(() => setRunnerEnv('RUNNER_ONLY_TOKEN', undefined))
        )

        const network = agentNetworkAllowlist({
          apiUrl: 'https://kitman.test',
          providerHosts: harnessAdapter('pi')?.providerHosts ?? [],
          agent: { hosts: ['docs.example.com'] }
        })

        const attempt = yield* Effect.forkChild(
          execute(core, request({ sharedRunner: true, sandbox: { backend: 'srt', policy: srtPolicy(network) } }))
        )

        yield* core.answered('terminal.send')

        // Pi carries the operator's login, so its proxy holds the placeholders' tokens even before one exists.
        const [srt, flag, settings, secrets, , separator, ...harness] = argvOf(core)

        expect([srt, flag, secrets, separator, ...harness.slice(0, 2)]).toEqual([
          '/opt/srt/bin/srt-step',
          '--settings',
          '--secrets',
          '--',
          'pi',
          '--no-skills'
        ])
        expect(decodeJsonStringSync(yield* fs.readFileString(settings ?? ''))).toMatchObject({
          network: {
            allowedDomains: expect.arrayContaining(['kitman.test', 'docs.example.com']),
            strictAllowlist: true
          }
        })
        expect(launched(core).env).toMatchObject({
          npm_config_cache: expect.stringMatching(/kitman-harness-.+\/cache\/npm$/)
        })
        // The Runner's PATH, which found the Harness.
        expect(launched(core).env).toMatchObject({ PATH: runnerEnv('PATH') })
        expect(launched(core).env).not.toHaveProperty('RUNNER_ONLY_TOKEN')
        expect(keptNames(core)).toEqual(expect.arrayContaining(['PATH', 'HOME', 'npm_config_cache', 'TERM']))
        expect(keptNames(core)).not.toContain('RUNNER_ONLY_TOKEN')
        expect(launchedArgv(core).join(' ')).not.toContain('runner-secret')

        yield* core.report('t1', 'done')
        yield* Fiber.join(attempt)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('in srt, lets Claude Code write only its sessions for this worktree in the home directory', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const fs = yield* FileSystem.FileSystem

      const attempt = yield* Effect.forkChild(
        execute(
          core,
          withLaunch(
            { brief: { ...brief, harness: 'claude' } },
            { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } }
          )
        )
      )

      yield* core.answered('terminal.send')

      const argv = argvOf(core)
      const written = decodeJsonStringSync(yield* fs.readFileString(argv[2] ?? ''))
      const sessions = `${harnessHome}/.claude/projects/-runner-worktree-task-1`

      // The binary the Runner found starts in srt, not the first `claude` on PATH.
      expect(argv[argv.indexOf('--') + 1]).toBe('/opt/claude/bin/claude')
      expect(written).toMatchObject({
        filesystem: { allowWrite: expect.arrayContaining([sessions]), allowRead: expect.arrayContaining([sessions]) }
      })

      for (const parent of [harnessHome, `${harnessHome}/.claude`, `${harnessHome}/.claude/projects`])
        expect(written).toMatchObject({ filesystem: { allowWrite: expect.not.arrayContaining([parent]) } })

      yield* core.report('t1', 'done')
      yield* Fiber.join(attempt)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('in srt, refuses a Codex Step before starting it, saying why', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      const outcome = yield* execute(
        core,
        withLaunch(
          { brief: { ...brief, harness: 'codex' } },
          { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } }
        )
      )

      expect(outcome).toMatchObject({ status: 'failed', reason: 'harness_unsupported_in_sandbox' })
      expect(callsTo(core, 'terminal.run')).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live(
    'in docker, runs docker exec into the attempt’s container with env names and no values, and adds no PATH',
    () =>
      Effect.gen(function* () {
        const core = fakeCore()
        const docker = fakeContainers()

        yield* execute(
          core,
          withLaunch(
            {},
            {
              sharedRunner: true,
              sandbox: {
                backend: 'docker',
                policy: { ...srtPolicy({ hosts: [] }), environment: { GIT_AUTHOR_NAME: 'Kitman' } }
              }
            }
          ),
          docker.containers
        )

        const argv = argvOf(core)
        const container = argv.indexOf('kitman-agent-attempt-1')

        expect(argv.slice(0, 5)).toEqual(['docker', 'exec', '-it', '-w', '/runner/worktree/task-1'])
        expect(argv.slice(5, container)).toEqual(
          expect.arrayContaining(['-e', 'TERM', '-e', 'KITMAN_STEP_CREDENTIAL', '-e', 'GIT_AUTHOR_NAME'])
        )
        expect(argv.slice(container + 1, container + 3)).toEqual(['pi', '--no-skills'])
        expect(argv.join(' ')).not.toMatch(/ksa1\.credential|=Kitman/)
        expect(launched(core).env).toMatchObject({ KITMAN_STEP_CREDENTIAL: 'ksa1.credential' })
        expect(launched(core).env).not.toHaveProperty('PATH')
      })
  )

  it.live('launches codex with --no-daemon, for a new session and a resumed one', () =>
    Effect.gen(function* () {
      const fresh = fakeCore()

      yield* execute(fresh, withLaunch({ brief: { ...brief, harness: 'codex' } }))

      const resumed = fakeCore()

      yield* execute(
        resumed,
        withLaunch({
          brief: { ...brief, harness: 'codex' },
          session: { id: 'c-1', transcript: '/home/runner/.codex/sessions/rollout-c-1.jsonl', workspaceRestored: true }
        })
      )

      expect(argvOf(fresh)).toContain('--no-daemon')
      expect(argvOf(resumed).slice(0, 3)).toEqual(['codex', 'resume', 'c-1'])
      expect(argvOf(resumed)).toContain('--no-daemon')
    })
  )

  it.effect(
    'fails the launch of a Harness that reports no status within 120 s, quoting its screen, and removes its terminal',
    () =>
      Effect.gen(function* () {
        const core = fakeCore({ silent: true, screen: 'Loading plugins…\n' })
        const attempt = yield* Effect.forkChild(execute(core, request()))

        yield* core.answered('terminal.run')
        yield* TestClock.adjust('119 seconds')

        expect(attempt.pollUnsafe()).toBeUndefined()

        yield* TestClock.adjust('2 seconds')

        expect(yield* Fiber.join(attempt)).toMatchObject({
          status: 'failed',
          reason: 'harness_launch_timeout',
          summary: 'The Harness reported no status within 120 s of its launch. Its screen ended: Loading plugins…'
        })
        expect(sentTexts(core)).toEqual([])
        expect(yield* attemptTerminals(core)).toEqual([])
      })
  )

  // Claude Code 2.1.333's added directory dialog at 200 columns: its title and path on lines of their own, 14 lines up.
  const addedDirectoryDialog = [
    ' ▐▛███▛█   Claude Code v2.1.333',
    '',
    '─'.repeat(200),
    '  Adding a new directory:',
    '',
    '  /tmp/kitman-harness-XA1',
    '',
    "  This session hasn't worked here before. Is this a directory you created or one you trust?",
    "  Claude Code'll be able to read, edit, and execute files here. Its skills, commands, and agents load and can run commands, and so can the git settings of its repository. Your answer holds for this",
    '  session. Starting Claude Code in this directory and trusting it there lasts, and covers its whole repository or everything below it.',
    '',
    '  Security guide',
    '',
    '  ❯ No, exit',
    '    Yes, add it',
    '',
    '  Enter to confirm · Esc to cancel',
    ''
  ].join('\n')

  // Claude Code 2.1.333's own wording and menu lines.
  it.live.each([
    {
      prompt: 'trust prompt for an added directory',
      reportsBlocked: false,
      screen: addedDirectoryDialog
    },
    {
      prompt: 'folder trust prompt',
      reportsBlocked: true,
      screen:
        ' Quick safety check: Is this a project you created or one you trust?\n\n ❯ No, exit\n   Yes, I trust this folder\n'
    }
  ])(
    'fails a Claude launch on its $prompt at once, as a setup prompt that starts the Step again and holds no Harness',
    ({ prompt, reportsBlocked, screen }) =>
      Effect.gen(function* () {
        const core = fakeCore({ silent: true, screen })
        const attempt = yield* Effect.forkChild(execute(core, withLaunch({ brief: { ...brief, harness: 'claude' } })))

        yield* core.answered('terminal.run')

        if (reportsBlocked) yield* core.report('t1', 'blocked')

        expect(yield* Fiber.join(attempt).pipe(Effect.timeout('4 seconds'))).toMatchObject({
          status: 'failed',
          reason: 'harness_setup_prompt',
          summary: expect.stringContaining(`The agent stopped at its ${prompt}, which Kitman answers before launch.`)
        })
        expect(sentTexts(core)).toEqual([])
        expect(yield* attemptTerminals(core)).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('does not read a launch screen that only quotes a trust option as a setup prompt', () =>
    Effect.gen(function* () {
      const core = fakeCore({ screen: 'The screen showed "Yes, add it" and "No, exit".\n' })

      expect(yield* execute(core, withLaunch({ brief: { ...brief, harness: 'claude' } }))).toEqual({
        status: 'settled'
      })
      expect(sentTexts(core)).toEqual([start])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("does not read another Harness's screen as Claude Code's trust prompt", () =>
    Effect.gen(function* () {
      const core = fakeCore({ silent: true, screen: 'Do you trust the files in this folder?\n' })
      const attempt = yield* Effect.forkChild(execute(core, request()))

      yield* core.answered('terminal.run')
      yield* TestClock.adjust('121 seconds')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'harness_interactive_prompt' })
    })
  )

  it.live('fails the attempt when its terminal is lost before an Output', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.lose('t1')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'terminal_lost' })
    })
  )

  it.live('fails the attempt when its terminal finishes before an Output', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.exit('t1')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'output_missing' })
    })
  )

  it.live('judges a turn it missed from the fresh snapshot, rather than hang', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.refuse('terminal.send', 'unavailable')
      yield* core.behind(core.report('t1', 'done'))

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'output_missing' })
    })
  )

  it.live('reconnects when the core restarts mid-turn, and settles on the Output submitted after', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      let submitted = false
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.sync(() => submitted) })))

      yield* core.answered('terminal.send')
      yield* core.restart
      yield* core.answered('events.subscribe', 2)
      submitted = true
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  )

  it.effect('fails with the lost connection when the core stays unreachable past 30 s', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.setReachable(false)
      yield* TestClock.adjust('29 seconds')

      expect(attempt.pollUnsafe()).toBeUndefined()

      yield* TestClock.adjust('2 seconds')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'herdr_core_connection_lost' })
    })
  )

  it.effect('fails with the lost connection when a replacement connection never gets its snapshot within 30 s', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.setStalled(true)
      yield* core.restart
      yield* TestClock.adjust('31 seconds')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'herdr_core_connection_lost' })
    })
  )

  it.live('fails the attempt when its Harness is lost during events it missed, judged from the fresh snapshot', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })

      const attempt = yield* Effect.forkChild(
        execute(core, request({ settled: Effect.succeed(false), executionTimeoutMs: 5_000 }))
      )

      yield* core.answered('terminal.send')
      yield* core.behind(core.lose('t1'))

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'terminal_lost' })
    })
  )

  it.live('says what the screen showed when the agent stays blocked, with credentials masked', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      const outcome = yield* Fiber.join(attempt)

      expect(outcome).toMatchObject({ status: 'blocked', summary: expect.stringContaining('Do you want to proceed?') })
      expect(outcome).toMatchObject({ summary: expect.not.stringContaining('abc123') })
    })
  )

  it.live('fails as a lost login an agent blocked on its refused login, so its Step starts again', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true, screen: '  ⎿  OAuth token revoked · Please run /login\n' })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({
        status: 'failed',
        reason: 'harness_login_lost',
        summary: expect.stringContaining('OAuth token revoked')
      })
    })
  )

  it.live.each([
    'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
    'Your access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.',
    'Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again.'
  ])('fails as a lost login when Codex shows its documented refresh token refusal: %s', message =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true, screen: `${message}\n` })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'error')

      expect(yield* Fiber.join(attempt)).toMatchObject({
        status: 'failed',
        reason: 'harness_login_lost',
        summary: expect.stringContaining('Your access token could not be refreshed')
      })
    })
  )

  it.live.each([
    'Error reading docs/research/environments/codex-login.md: refresh_token_reused\n',
    'const code = "refresh_token_invalidated"\n',
    'case "refresh_token_expired":\n'
  ])('does not treat bare refresh_token error codes in terminal output as a lost login: %s', screen =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true, screen })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  // KIT-547: under load another Claude Code session's save dropped the workspace's trust from `.claude.json`.
  it.live('fails an agent blocked at the folder trust prompt as a setup prompt, so its Step starts again', () =>
    Effect.gen(function* () {
      const core = fakeCore({
        holdsTurn: true,
        screen: ' Do you trust the files in this folder?\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n'
      })

      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({
        status: 'failed',
        reason: 'harness_setup_prompt',
        summary: expect.stringContaining('Yes, I trust this folder')
      })
    })
  )

  it.effect('fails a launch silent at the folder trust prompt as a setup prompt, so its Step starts again', () =>
    Effect.gen(function* () {
      const core = fakeCore({
        silent: true,
        screen: ' Do you trust the files in this folder?\n\n ❯ No, exit\n   Yes, I trust this folder\n'
      })

      const attempt = yield* Effect.forkChild(execute(core, request()))

      yield* core.answered('terminal.run')
      yield* TestClock.adjust('121 seconds')

      expect(yield* Fiber.join(attempt)).toMatchObject({
        status: 'failed',
        reason: 'harness_setup_prompt',
        summary: expect.stringContaining('Yes, I trust this folder')
      })
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  )

  it.effect('fails a launch silent at a prompt Kitman cannot answer, naming the prompt, so it is not retried', () =>
    Effect.gen(function* () {
      const core = fakeCore({
        silent: true,
        screen:
          'mise config files in /runner/worktree/task-1 are not trusted. Trust them?\n\n  Yes   No   All\n\n←/→ toggle • y/n/a • enter submit\n'
      })

      const attempt = yield* Effect.forkChild(execute(core, request()))

      yield* core.answered('terminal.run')
      yield* TestClock.adjust('121 seconds')

      expect(yield* Fiber.join(attempt)).toMatchObject({
        status: 'failed',
        reason: 'harness_interactive_prompt',
        summary: expect.stringMatching(
          /^The Harness stopped at a prompt before it started: mise config files in \/runner\/worktree\/task-1 are not trusted\. Trust them\?/
        )
      })
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  )

  it.live('fails an agent blocked at the Code Mode opt-in as a setup prompt', () =>
    Effect.gen(function* () {
      const core = fakeCore({
        holdsTurn: true,
        screen: ' Code Mode (experimental)\n\n ❯ No, start without it\n   Yes, turn on Code Mode\n'
      })

      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'failed', reason: 'harness_setup_prompt' })
    })
  )

  it.live.each([
    {
      name: "a Claude agent's own menu with the added directory prompt's options",
      harness: 'claude',
      screen: ' Add a changelog note?\n\n ❯ 1. Yes, add it\n   2. Show the diff\n   3. No, leave it out\n'
    },
    {
      name: "a Claude agent's own adjacent menu with the added directory prompt's options and no dialog title",
      harness: 'claude',
      screen: ' Add a changelog note for /tmp/kitman-harness-XA1?\n\n ❯ 1. Yes, add it\n   2. No, leave it out\n'
    },
    {
      name: "a Claude agent's menu below a quoted dialog title that names no directory",
      harness: 'claude',
      screen:
        ' The dialog said "Adding a new directory:" earlier.\n Adding a new directory:\n\n ❯ 1. Yes, add it\n   2. No, leave it out\n'
    },
    {
      name: "another Harness's screen with Claude Code's added directory prompt",
      harness: 'pi',
      screen: addedDirectoryDialog
    }
  ])('reports $name as blocked', ({ harness, screen }) =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true, screen })

      const attempt = yield* Effect.forkChild(
        execute(core, withLaunch({ brief: { ...brief, harness } }, { settled: Effect.succeed(false) }))
      )

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('reports as blocked an agent that only quotes the folder trust option', () =>
    Effect.gen(function* () {
      const core = fakeCore({
        holdsTurn: true,
        screen: 'The screen showed "Yes, I trust this folder" and "No, exit".\nShould I continue?\n'
      })

      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  it.live('reports as blocked an agent whose login error is only in what it read earlier', () =>
    Effect.gen(function* () {
      const quoted = `The Step failed with "OAuth token revoked · Please run /login".\n${'Reading the code.\n'.repeat(14)}`
      const core = fakeCore({ holdsTurn: true, screen: `${quoted}Do you want to proceed? 1. Yes 2. No\n` })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  it.live('keeps following an agent that leaves blocked within the grace', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.send')
      yield* core.report('t1', 'blocked')
      yield* core.report('t1', 'working')

      expect(Option.isNone(yield* Fiber.join(attempt).pipe(Effect.timeoutOption('120 millis')))).toBe(true)

      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  it.effect(
    'sends the brief to an agent that is blocked only while it starts, on a host too loaded to look in time',
    () =>
      Effect.gen(function* () {
        const core = fakeCore({ silent: true })
        const clock = yield* sleepWatchingClock
        // The startup grace is the backend's blocked grace, as that is the shorter.
        const blockedGrace = clock.next(50)

        const attempt = yield* Effect.forkChild(
          execute(core, request()).pipe(Effect.provideService(Clock.Clock, clock.clock))
        )

        yield* core.answered('events.subscribe')
        yield* core.report('t1', 'blocked')
        yield* Deferred.await(blockedGrace.started)
        yield* TestClock.adjust('20 millis')

        expect(blockedGrace.outcome).toBeUndefined()
        expect(callsTo(core, 'terminal.send')).toEqual([])

        yield* core.report('t1', 'idle')

        expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
        expect(sentTexts(core)).toEqual([start])
        expect(blockedGrace.outcome).toBe('cut_short')
      })
  )

  it.live('waits for a terminal still starting to settle, then gives it its brief and runs the Step', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      // herdr-core refuses a send this way while the terminal's output has not settled.
      yield* core.refuse('terminal.send', 'unavailable')

      const attempt = yield* Effect.forkChild(execute(core, request()))

      yield* core.answered('terminal.send')
      yield* Effect.sleep('50 millis')
      yield* core.allow('terminal.send')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core).at(-1)).toBe(start)
      expect(callsTo(core, 'terminal.run')).toHaveLength(1)
    })
  )

  it.live('starts the Harness once more in a fresh pane when its first never settles', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* core.refuse('terminal.send', 'unavailable')

      const attempt = yield* Effect.forkChild(executeWith(core, request(), { paneSettleMs: 100 }))

      yield* core.answered('terminal.run', 2)
      yield* core.allow('terminal.send')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core).at(-1)).toBe(start)
    })
  )

  it.live("fails as the Runner's infrastructure when neither pane settles", () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* core.refuse('terminal.send', 'unavailable')

      const outcome = yield* executeWith(core, request(), { paneSettleMs: 100 })

      expect(outcome).toMatchObject({ status: 'failed', reason: 'terminal_unsettled' })
      expect('summary' in outcome ? outcome.summary : '').toContain("failure of the Runner's infrastructure")
      expect(callsTo(core, 'terminal.run')).toHaveLength(2)
    })
  )

  it.live.each(['host', 'srt', 'docker'] as const)(
    'sets the Step’s own herdr-core session in its command on %s, as the core sets its own in the terminal',
    backend =>
      Effect.gen(function* () {
        const core = fakeCore()
        const { containers } = fakeContainers()

        yield* execute(
          core,
          withLaunch(
            { brief: { ...brief, harness: 'claude' } },
            { sandbox: { backend, policy: srtPolicy({ hosts: ['kitman.test'] }) } }
          ),
          containers
        )

        const [command, session, socket] = terminalArgv(core)

        expect(command).toBe('env')
        expect(session).toMatch(/^HC_SESSION=kitman-step-[0-9a-f]{8}-[0-9a-f]{12}$/u)
        expect(socket).toBe('HC_SOCKET=')

        if (backend === 'srt') expect(keptNames(core)).toEqual(expect.arrayContaining(['HC_SESSION', 'HC_SOCKET']))

        if (backend === 'docker')
          expect(launchedArgv(core)).toEqual(expect.arrayContaining(['HC_SESSION', 'HC_SOCKET']))
      })
  )

  it.live('starts the fresh pane in a scope of its own', () =>
    Effect.gen(function* () {
      const core = fakeCore()
      let scopes = 0

      const stepProcesses = Layer.succeed(
        StepProcesses,
        StepProcesses.of({
          scoped: true,
          contain: (_runnerId, _attemptId, argv) => Effect.sync(() => [`scope-${(scopes += 1)}`, ...argv]),
          dockerEnvironment: () => Effect.succeed({}),
          reapAttempt: () => Effect.succeed([]),
          reapRunner: () => Effect.succeed([]),
          attemptRunning: () => Effect.succeed(false),
          watchCommands: () => () => Effect.succeed(false),
          watchMemory: () => Effect.undefined,
          problems: Effect.succeed([])
        })
      )

      yield* core.refuse('terminal.send', 'unavailable')

      const attempt = yield* Effect.forkChild(
        AgentBackend.use(backend => Effect.result(backend.execute(request()))).pipe(
          Effect.map(Result.merge),
          Effect.provide(backendLayer(core, undefined, undefined, stepProcesses, { paneSettleMs: 100 }))
        )
      )

      yield* core.answered('terminal.run', 2)
      yield* core.allow('terminal.send')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(callsTo(core, 'terminal.run').map(({ argv }) => (Array.isArray(argv) ? argv[0] : undefined))).toEqual([
        'scope-1',
        'scope-2'
      ])
    })
  )

  it.live("fails as the Runner's infrastructure when herdr-core refuses the fresh pane, stopping the first once", () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* core.refuse('terminal.send', 'unavailable')

      const attempt = yield* Effect.forkChild(executeWith(core, request(), { paneSettleMs: 100 }))

      yield* core.answered('terminal.run')
      yield* core.refuse('terminal.run', 'failed')

      const outcome = yield* Fiber.join(attempt)

      expect(outcome).toMatchObject({ status: 'failed', reason: 'terminal_unsettled' })
      expect('summary' in outcome ? outcome.summary : '').toContain("failure of the Runner's infrastructure")
      expect(callsTo(core, 'terminal.rm')).toHaveLength(1)
    })
  )

  it('gives a starting pane longer to settle the more loaded its host', () => {
    expect(paneSettleMs(0, 16)).toBe(120_000)
    expect(paneSettleMs(32, 16)).toBe(240_000)
    expect(paneSettleMs(400, 16)).toBe(360_000)
  })

  it.live('reports blocked when the agent is blocked before its brief can go in', () =>
    Effect.gen(function* () {
      const core = fakeCore({ silent: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ settled: Effect.succeed(false) })))

      yield* core.answered('terminal.run')
      yield* core.report('t1', 'blocked')

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'blocked' })
    })
  )

  describe.skipIf(process.platform !== 'linux')('on Linux', () => {
    it.live('kills a detached grandchild the agent started once its Step ends', () =>
      Effect.gen(function* () {
        const core = fakeCore({ holdsTurn: true })
        const submitted = yield* Ref.make(false)
        const base = parentAttempt()
        const attemptId = `attempt-reaped-${process.pid}`

        const attempt = yield* Effect.forkChild(
          execute(
            core,
            request({
              attempt: { ...base, attempt: { ...base.attempt, id: attemptId } },
              launch: { ...request().launch, brief: { ...brief, stepAttemptId: attemptId } },
              settled: Ref.get(submitted)
            })
          )
        )

        yield* core.answered('terminal.send')

        const env = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.String))(terminalEnv(core))

        // A Runner id of its own, as a Runner another test starts stops whatever its id names.
        const grandchild = yield* startDetachedGrandchild({
          ...env,
          KITMAN_STEP_RUNNER: `runner-reaped-${process.pid}`
        }).pipe(Effect.provide(BunServices.layer))

        expect(processAlive(grandchild)).toBe(true)

        yield* Ref.set(submitted, true)
        yield* core.report('t1', 'done')

        expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })

        const stillAlive = yield* Effect.sync(() => processAlive(grandchild)).pipe(
          Effect.repeat({ until: alive => !alive, schedule: Schedule.spaced('10 millis'), times: 200 })
        )

        expect(stillAlive).toBe(false)
      })
    )
  })

  it.live(
    'runs the terminal in the attempt’s containment, its Docker clients through the attempt’s labels, and stops what it holds once the Step ends',
    () =>
      Effect.gen(function* () {
        const core = fakeCore()
        const reaped: string[] = []

        const stepProcesses = Layer.succeed(
          StepProcesses,
          StepProcesses.of({
            scoped: true,
            contain: (runnerId, attemptId, argv) => Effect.succeed(['scoped', runnerId, attemptId, ...argv]),
            dockerEnvironment: (runnerId, attemptId) =>
              Effect.succeed({ DOCKER_HOST: `unix:///runs/${runnerId}/${attemptId}/docker.sock` }),
            reapAttempt: (runnerId, attemptId) => Effect.sync(() => (reaped.push(`${runnerId} ${attemptId}`), [])),
            attemptRunning: () => Effect.succeed(false),
            watchCommands: () => () => Effect.succeed(false),
            watchMemory: () => Effect.undefined,
            reapRunner: () => Effect.succeed([]),
            problems: Effect.succeed([])
          })
        )

        const input = request()

        yield* execute(core, input, undefined, undefined, stepProcesses)

        expect(launchedArgv(core).slice(0, 3)).toEqual(['scoped', input.runnerId, input.attempt.attempt.id])
        expect(launched(core).env).toMatchObject({
          DOCKER_HOST: `unix:///runs/${input.runnerId}/${input.attempt.attempt.id}/docker.sock`
        })
        expect(reaped).toEqual([`${input.runnerId} ${input.attempt.attempt.id}`])
      })
  )

  it.live('starts one terminal when the core restarts after starting it but before replying', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* core.loseReply('terminal.run')

      expect(yield* execute(core, request())).toEqual({ status: 'settled' })
      expect(callsTo(core, 'terminal.run')).toHaveLength(1)
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  )

  it.live('sends the brief once when the core restarts after it went in but before replying', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* core.loseReply('terminal.send')

      expect(yield* execute(core, request())).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start])
    })
  )

  it.live('sends a steer once, reported undelivered, when the core restarts before replying to it', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const reports: boolean[] = []
      const notes = [{ messageId: 'message-1', text: 'Keep the public API unchanged' }]
      const submitted = yield* Ref.make(false)

      yield* core.loseReply('terminal.send', 2)

      const attempt = yield* Effect.forkChild(
        execute(
          core,
          request({
            settled: Ref.get(submitted),
            steering: {
              next: Effect.suspend(() => {
                const note = notes.shift()

                return note === undefined ? Effect.never : Effect.succeed(note)
              }),
              undelivered: Effect.succeed([]),
              report: (_note, delivered) => Effect.sync(() => void reports.push(delivered))
            }
          })
        )
      )

      yield* core.answered('events.subscribe', 2)
      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(sentTexts(core)).toEqual([start, 'Keep the public API unchanged'])
      expect(reports).toEqual([false])
    })
  )

  it.live('sends the brief again while the Harness shows no sign of taking it, up to three times', () =>
    Effect.gen(function* () {
      const core = fakeCore({ quietSend: true })

      expect(
        yield* execute(core, request({ settled: Effect.succeed(false), executionTimeoutMs: 1_000 }))
      ).toMatchObject({ status: 'failed', reason: 'timeout' })
      expect(sentTexts(core)).toEqual([start, start, start])
    })
  )

  it.live('does not send the brief again when its reply is lost before the Harness reports working', () =>
    Effect.gen(function* () {
      const core = fakeCore({ quietSend: true })

      yield* core.loseReply('terminal.send')

      expect(
        yield* execute(core, request({ settled: Effect.succeed(false), executionTimeoutMs: 2_000 }))
      ).toMatchObject({
        status: 'failed',
        reason: 'timeout'
      })
      expect(sentTexts(core)).toEqual([start])
    })
  )

  it.live('sends the next steer on a fresh connection after a steer lost to a core restart', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const reports: boolean[] = []
      const reported = yield* Deferred.make<void>()

      const notes = [
        { messageId: 'message-1', text: 'Keep the public API unchanged' },
        { messageId: 'message-2', text: 'Add a changelog entry' }
      ]

      yield* core.loseReply('terminal.send', 2)

      const attempt = yield* Effect.forkChild(
        execute(
          core,
          request({
            steering: {
              next: Effect.suspend(() => {
                const note = notes.shift()

                return note === undefined ? Effect.never : Effect.succeed(note)
              }),
              undelivered: Effect.succeed([]),
              report: (_note, delivered) =>
                Effect.suspend(() => {
                  reports.push(delivered)

                  return reports.length === 2 ? Deferred.succeed(reported, undefined) : Effect.void
                })
            }
          })
        )
      )

      yield* Deferred.await(reported)
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'settled' })
      expect(reports).toEqual([false, true])
      expect(sentTexts(core)).toEqual([start, 'Keep the public API unchanged', 'Add a changelog entry'])
    })
  )

  it.live('on cancel, interrupts, kills a terminal still there after the grace delay, then removes it', () => {
    const canceled = new AbortController()

    return Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true, ignoresStop: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ signal: canceled.signal })))

      yield* core.answered('terminal.send')
      canceled.abort()

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'canceled', reason: 'canceled' })
      expect(stops(core)).toEqual(['terminal.interrupt', 'terminal.kill', 'terminal.rm'])
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  })

  it.live('stops the terminal when the lease is revoked mid-Step', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request()))

      yield* core.answered('terminal.send')
      yield* Fiber.interrupt(attempt)

      expect(stops(core)).toEqual(['terminal.interrupt', 'terminal.rm'])
      expect(yield* attemptTerminals(core)).toEqual([])
    })
  )

  it.live('stops the terminal when the Runner shutdown signal fires', () => {
    const shutdown = new AbortController()

    return Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const attempt = yield* Effect.forkChild(execute(core, request({ signal: shutdown.signal })))

      yield* core.answered('terminal.send')
      shutdown.abort()

      expect(yield* Fiber.join(attempt)).toEqual({ status: 'canceled', reason: 'canceled' })
      expect(stops(core)).toEqual(['terminal.interrupt', 'terminal.rm'])
    })
  })
})

describe('herdr-core Agent Backend in docker', () => {
  const dockerRequest = (network: AgentSandboxNetwork, overrides: Partial<AgentBackendRequest> = {}) =>
    request({ sharedRunner: true, sandbox: { backend: 'docker', policy: srtPolicy(network) }, ...overrides })

  it.effect('removes the Runner’s leftover containers when it starts', () =>
    Effect.gen(function* () {
      const docker = fakeContainers()

      expect(
        yield* AgentBackend.use(backend => Effect.succeed(backend.sandboxBackends)).pipe(
          Effect.provide(backendLayer(fakeCore(), docker.containers))
        )
      ).toEqual(['host', 'srt', 'docker'])
      expect(docker.calls).toEqual([{ kind: 'remove', label: ['kitman.runner', 'runner-1'] }])
    })
  )

  it.live('starts Claude Code past its first-run screens in the attempt’s home, not the Runner’s', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      const runnerConfig = `${harnessHome}/.claude.json`
      yield* fs.remove(runnerConfig, { force: true })

      yield* execute(
        fakeCore(),
        withLaunch(
          { brief: { ...brief, harness: 'claude' }, session: { id: 'session-1', configDir, workspaceRestored: false } },
          dockerRequest({ hosts: [] })
        ),
        fakeContainers().containers
      )

      expect(decodeJsonStringSync(yield* fs.readFileString(`${configDir}/home/.claude.json`))).toEqual({
        hasCompletedOnboarding: true,
        codeModeCaveatsAcceptedV1: true,
        codeModeAutoModeCaveatAcceptedV1: true,
        projects: {
          '/runner/worktree/task-1': { hasTrustDialogAccepted: true },
          [configDir]: { hasTrustDialogAccepted: true }
        }
      })
      expect(yield* fs.exists(runnerConfig)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    { backend: 'host', input: () => request() },
    {
      backend: 'srt',
      input: () => request({ sharedRunner: true, sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } })
    },
    {
      backend: 'docker',
      input: () =>
        withLaunch({}, { sharedRunner: true, sandbox: { backend: 'docker', policy: srtPolicy({ hosts: [] }) } })
    }
  ] as const)('starts an agent in $backend with the thread budget', ({ backend, input }) =>
    Effect.gen(function* () {
      const core = fakeCore()
      const budget = { GOMAXPROCS: '3', RAYON_NUM_THREADS: '3', UV_THREADPOOL_SIZE: '3', VITEST_MAX_WORKERS: '3' }

      yield* execute(core, input(), backend === 'docker' ? fakeContainers().containers : undefined)

      expect(terminalEnv(core)).toMatchObject(budget)

      if (backend === 'srt') expect(keptNames(core)).toEqual(expect.arrayContaining(Object.keys(budget)))

      if (backend === 'docker') {
        const argv = argvOf(core)

        for (const name of Object.keys(budget))
          expect(
            argv.some((arg, at) => arg === name && argv[at - 1] === '-e'),
            `-e ${name}`
          ).toBe(true)
      }
    })
  )

  it.live('hands a host agent a token of its own for the Runner’s verification queue, revoked as it ends', () =>
    Effect.gen(function* () {
      const core = fakeCore()
      const queue = fakeVerificationQueue()

      yield* AgentBackend.use(agents => agents.execute({ ...request(), settled: core.turnEnded })).pipe(
        Effect.provide(
          backendLayer(core, undefined, undefined, undefined, { verificationQueue: Effect.succeed(queue.access) })
        )
      )

      expect(terminalEnv(core)).toMatchObject({
        [verifyQueueUrlVariable]: 'http://127.0.0.1:43123',
        [verifyQueueTokenVariable]: 'attempt-token-1'
      })
      expect(queue.grants).toEqual([
        { attemptId: 'attempt-1', workspace: '/runner/worktree/task-1', sandboxed: false, blockedHosts: [] }
      ])
      expect(queue.revoked()).toEqual(['attempt-token-1'])
    })
  )

  it.live(
    'lets an agent in srt reach the Runner’s verification queue through srt’s proxy, and no other loopback port',
    () =>
      Effect.gen(function* () {
        const core = fakeCore({ holdsTurn: true })
        const fs = yield* FileSystem.FileSystem
        const queue = fakeVerificationQueue()

        const attempt = yield* Effect.forkChild(
          AgentBackend.use(agents =>
            agents.execute(
              request({
                sharedRunner: true,
                projectPlatform: 'macos',
                sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) }
              })
            )
          ).pipe(
            Effect.provide(
              backendLayer(core, undefined, undefined, undefined, { verificationQueue: Effect.succeed(queue.access) })
            )
          )
        )

        yield* core.answered('terminal.send')

        const env = terminalEnv(core)

        expect(env).toBeDefined()
        expect(env).toMatchObject({
          [verifyQueueUrlVariable]: 'http://127.0.0.1:43123',
          [verifyQueueTokenVariable]: 'attempt-token-1',
          [verifyQueueProxiedVariable]: '1'
        })
        expect(keptNames(core)).toEqual(
          expect.arrayContaining([verifyQueueUrlVariable, verifyQueueTokenVariable, verifyQueueProxiedVariable])
        )

        const argv = argvOf(core)
        const settings = decodeJsonStringSync(yield* fs.readFileString(argv[argv.indexOf('--settings') + 1] ?? ''))

        expect(settings).toMatchObject({ network: { allowedDomains: expect.arrayContaining(['127.0.0.1:43123']) } })
        expect(queue.grants).toEqual([
          {
            attemptId: 'attempt-1',
            workspace: '/runner/worktree/task-1',
            sandboxed: true,
            hosts: ['github.com'],
            blockedHosts: [],
            projectPlatform: 'macos'
          }
        ])

        yield* core.report('t1', 'done')
        yield* Fiber.join(attempt)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('lets an agent in docker reach the Runner’s verification queue by a socket mounted into its container', () =>
    Effect.gen(function* () {
      const core = fakeCore()
      const docker = fakeContainers()
      const queue = fakeVerificationQueue()

      const input = withLaunch(
        {},
        { sharedRunner: true, sandbox: { backend: 'docker', policy: srtPolicy({ hosts: [] }) } }
      )

      yield* AgentBackend.use(agents => agents.execute({ ...input, settled: core.turnEnded })).pipe(
        Effect.provide(
          backendLayer(core, docker.containers, undefined, undefined, {
            verificationQueue: Effect.succeed(queue.access)
          })
        )
      )

      const env = terminalEnv(core)

      expect(env).toBeDefined()
      expect(env).toMatchObject({
        [verifyQueueTokenVariable]: 'attempt-token-1',
        [verifyQueueSocketVariable]: '/kitman/verify/queue.sock'
      })

      const argv = argvOf(core)

      for (const name of [verifyQueueUrlVariable, verifyQueueTokenVariable, verifyQueueSocketVariable])
        expect(
          argv.some((arg, at) => arg === name && argv[at - 1] === '-e'),
          `-e ${name}`
        ).toBe(true)

      const [socket] = queue.sockets

      expect(socket).toMatch(/\/queue\.sock$/u)
      expect(runs(docker.calls).find(run => run.name.startsWith('kitman-agent-'))?.mounts).toContainEqual({
        source: socket?.slice(0, -'/queue.sock'.length),
        target: '/kitman/verify'
      })
      expect(queue.grants).toEqual([
        {
          attemptId: 'attempt-1',
          workspace: '/runner/worktree/task-1',
          sandboxed: true,
          hosts: ['github.com'],
          blockedHosts: []
        }
      ])
      expect(queue.revoked()).toEqual(['attempt-token-1'])
    })
  )

  it.live('hands a host agent the Runner’s ssh-agent, which `herdr-core serve` may have started without', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(core, request()).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', SSH_AUTH_SOCK: '/run/agent.sock' } }))
        )
      )

      expect(terminalEnv(core)).toMatchObject({ SSH_AUTH_SOCK: '/run/agent.sock', GIT_AUTHOR_NAME: 'Kitman' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a host agent a temp directory in its config directory, which goes with the attempt', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(core, request()).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', TMPDIR: '/tmp' } })))
      )

      expect(terminalEnv(core)?.TMPDIR).toMatch(/\/kitman-harness-[^/]+\/tmp$/u)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps a host agent’s Secret named TMPDIR, saving Kitman’s logs in its attempt’s temp directory still', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(
        core,
        withLaunch({
          secrets: { TMPDIR: '/operator/tmp' },
          secretDestinations: { TMPDIR: { scope: 'team', hosts: ['grafana.example.com'], version: 'v1' } }
        })
      )

      expect(terminalEnv(core)?.TMPDIR).toBe('/operator/tmp')
      expect(terminalEnv(core)?.KITMAN_STEP_LOG_DIR).toMatch(/\/kitman-harness-[^/]+\/tmp$/u)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('has srt give a Pi agent and its Step MCP a temp directory that goes with the attempt', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(
        core,
        request({ sharedRunner: true, sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } })
      )

      expect(terminalEnv(core)?.CLAUDE_CODE_TMPDIR).toMatch(/\/kitman-harness-[^/]+\/tmp$/u)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts the Harness in the container inside the wrapper that trusts the workspace’s mise config', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(core, request())

      const argv = launchedArgv(core)
      const mise = miseWrapperAt(argv)

      expect(argv.indexOf('kitman-agent-attempt-1')).toBeLessThan(mise)
      expect(argv.slice(mise + 3, mise + 6)).toEqual(['sh', '/runner/worktree/task-1', 'pi'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves OpenCode looking for its config in the attempt’s home, not the operator’s XDG_CONFIG_HOME', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const operatorConfig = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-xdg-config-' })
      const core = fakeCore()

      yield* execute(
        core,
        withLaunch({ brief: { ...brief, harness: 'opencode' } }, dockerRequest({ hosts: [] })),
        fakeContainers().containers
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', XDG_CONFIG_HOME: operatorConfig } }))
        )
      )

      expect(terminalEnv(core)?.XDG_DATA_HOME).toMatch(/kitman-harness-.*\/data$/u)
      expect(terminalEnv(core)).not.toHaveProperty('XDG_CONFIG_HOME')
      expect(launchedArgv(core)).not.toContain('XDG_CONFIG_HOME')
      expect(yield* fs.exists(`${operatorConfig}/opencode`)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reports a home it cannot write as the Harness config, not the container', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-' })
      yield* fs.makeDirectory(`${configDir}/home/.claude.json`, { recursive: true })

      const outcome = yield* execute(
        fakeCore(),
        withLaunch(
          { brief: { ...brief, harness: 'claude' }, session: { id: 'session-1', configDir, workspaceRestored: false } },
          dockerRequest({ hosts: [] })
        ),
        fakeContainers().containers
      )

      expect(outcome).toMatchObject({ status: 'failed', reason: 'harness_config_unwritable' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    "gives a Step's Secrets as references, behind the Runner's proxy that refuses one sent to a host its Secret does not allow",
    ctx =>
      Effect.gen(function* () {
        if (!unixSocketsAllowed) return ctx.skip()
        const fs = yield* FileSystem.FileSystem
        const core = fakeCore({ holdsTurn: true })
        const docker = fakeContainers()
        const refusals: unknown[] = []
        const submitted = yield* Ref.make(false)

        const attempt = yield* Effect.forkChild(
          execute(
            core,
            withLaunch(grafana, {
              ...dockerRequest({ hosts: ['grafana.example.com', 'evil.example.com'] }),
              settled: Ref.get(submitted),
              recordRefusal: refusal => Effect.sync(() => void refusals.push(refusal))
            }),
            docker.containers
          )
        )

        yield* core.answered('terminal.send')

        const socket = `${harnessHome}/.cache/kitman/step-secrets/attempt-1/proxy.sock`
        const [proxy, agent] = runs(docker.calls)
        const trust = agent?.mounts.find(mount => mount.target === '/kitman/trust.pem')

        expect(proxy).toMatchObject({
          network: 'kitman-agent-net-attempt-1',
          alias: 'kitman-egress',
          command: ['bun', '/kitman/egress-proxy.ts', '--relay', '/kitman/proxy.sock'],
          mounts: expect.arrayContaining([{ source: socket, target: '/kitman/proxy.sock' }])
        })
        // Never on the bridge, where another Step's container could reach the proxy that holds these Secrets.
        expect(docker.calls.filter(call => call.kind === 'connect')).toEqual([])
        expect(agent).toMatchObject({
          network: 'kitman-agent-net-attempt-1',
          env: {
            HTTPS_PROXY: 'http://kitman-egress:3128',
            SSL_CERT_FILE: '/kitman/trust.pem',
            NODE_EXTRA_CA_CERTS: '/kitman/trust.pem'
          }
        })
        expect(trust).toMatchObject({ readOnly: true })
        expect(launched(core).env).toMatchObject({ GRAFANA_TOKEN: 'secret://team/GRAFANA_TOKEN' })
        expect(encodeUnknownJsonStringSync([docker.calls, launched(core)])).not.toContain(planted)

        const status = yield* proxiedStatus({
          open: () => connect(socket),
          host: 'evil.example.com',
          port: 443,
          ca: yield* fs.readFileString(trust?.source ?? ''),
          headers: { authorization: 'Bearer secret://team/GRAFANA_TOKEN' }
        })

        expect(status).toBe(403)

        yield* Ref.set(submitted, true)
        yield* core.report('t1', 'done')
        yield* Fiber.join(attempt)

        expect(refusals).toEqual([
          {
            reference: 'secret://team/GRAFANA_TOKEN',
            host: 'evil.example.com',
            reason: 'The Secret may be sent only to grafana.example.com.'
          }
        ])
        expect(yield* fs.exists(socket)).toBe(false)
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('runs the Harness in a container from the pinned image, behind the egress proxy', () =>
    Effect.gen(function* () {
      const docker = fakeContainers()

      const network = agentNetworkAllowlist({
        apiUrl: 'https://kitman.test',
        providerHosts: [],
        agent: { hosts: ['docs.example.com'] }
      })

      expect(yield* execute(fakeCore(), dockerRequest(network), docker.containers)).toEqual({ status: 'settled' })

      const [proxy, agent] = runs(docker.calls)

      expect(proxy).toMatchObject({
        name: 'kitman-egress-attempt-1',
        command: ['bun', '/kitman/egress-proxy.ts', expect.stringContaining('docs.example.com')]
      })
      expect(agent).toMatchObject({
        name: 'kitman-agent-attempt-1',
        image,
        network: 'kitman-agent-net-attempt-1',
        user: '1000:1000',
        workdir: '/runner/worktree/task-1',
        env: { HTTPS_PROXY: 'http://kitman-egress:3128' },
        command: ['sleep', 'infinity']
      })
      expect(encodeUnknownJsonStringSync(agent)).not.toContain('ksa1.credential')
    })
  )

  it.live("sends an Agent with an open network through the proxy, which keeps it off the Runner's machine", () =>
    Effect.gen(function* () {
      const docker = fakeContainers()

      yield* execute(
        fakeCore(),
        request({
          sharedRunner: true,
          sandbox: { backend: 'docker', policy: { ...srtPolicy('open'), runnerHosts: ['kitman.test:443'] } }
        }),
        docker.containers
      )

      const [proxy, agent] = runs(docker.calls)

      expect(proxy?.command.slice(2)).toEqual(['*', '', expect.stringContaining('127.0.0.1'), 'kitman.test:443'])
      expect(agent).toMatchObject({
        network: 'kitman-agent-net-attempt-1',
        env: { HTTPS_PROXY: 'http://kitman-egress:3128' }
      })
    })
  )

  it.live('sends an Agent with an open network through a proxy that refuses what is blocked', () =>
    Effect.gen(function* () {
      const docker = fakeContainers()

      yield* execute(
        fakeCore(),
        request({
          sharedRunner: true,
          sandbox: {
            backend: 'docker',
            policy: { ...srtPolicy('open'), blockedHosts: ['evil.example', '*.wide.example'] }
          }
        }),
        docker.containers
      )

      const [proxy, agent] = runs(docker.calls)

      expect(proxy?.command.slice(2, 4)).toEqual(['*', 'evil.example,*.wide.example'])
      expect(agent).toMatchObject({
        network: 'kitman-agent-net-attempt-1',
        env: { HTTPS_PROXY: 'http://kitman-egress:3128' }
      })
    })
  )

  it.live('removes the container when the StepAttempt is canceled', () => {
    const canceled = new AbortController()

    return Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const docker = fakeContainers()

      const attempt = yield* Effect.forkChild(
        execute(core, dockerRequest({ hosts: [] }, { signal: canceled.signal }), docker.containers)
      )

      yield* core.answered('terminal.send')
      canceled.abort()

      expect(yield* Fiber.join(attempt)).toMatchObject({ status: 'canceled' })
      expect(removals(docker.calls).at(-1)).toEqual(['kitman.step-attempt', 'attempt-1'])
    })
  })

  it.live('removes the container when the lease is revoked mid-Step', () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const docker = fakeContainers()
      const attempt = yield* Effect.forkChild(execute(core, dockerRequest({ hosts: [] }), docker.containers))

      yield* core.answered('terminal.send')

      expect(removals(docker.calls)).toEqual([['kitman.runner', 'runner-1']])

      yield* Fiber.interrupt(attempt)

      expect(removals(docker.calls).at(-1)).toEqual(['kitman.step-attempt', 'attempt-1'])
    })
  )
})

const planted = 'glsa_planted_value_never_in_a_sandbox'

const grafana = {
  secrets: { GRAFANA_TOKEN: planted },
  secretDestinations: { GRAFANA_TOKEN: { scope: 'team' as const, hosts: ['grafana.example.com'], version: 'v1' } }
}

describe("a Step's Secrets", () => {
  it.live('reach a Harness on the host through its terminal env only', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(core, withLaunch(grafana))

      const { env, ...rest } = launched(core)

      expect(env).toMatchObject({ GRAFANA_TOKEN: planted })
      expect(encodeUnknownJsonStringSync(rest)).not.toContain(planted)
    })
  )

  it.live(
    'reach an srt sandbox as references, the values only in a registry the sandbox may not read, for its proxy',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const core = fakeCore({ holdsTurn: true })

        const attempt = yield* Effect.forkChild(
          execute(core, withLaunch(grafana, { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } })).pipe(
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'sk-ant-runner-key-planted' } })
              )
            )
          )
        )

        yield* core.answered('terminal.send')

        const argv = argvOf(core)
        const settings = decodeJsonStringSync(yield* fs.readFileString(argv[2] ?? ''))
        const registryFile = argv[4] ?? ''
        const registry = decodeJsonStringSync(yield* fs.readFileString(registryFile))

        expect(argv.slice(0, 2)).toEqual(['/opt/srt/bin/srt-step', '--settings'])
        expect(argv[3]).toBe('--secrets')
        expect(launched(core).env).toMatchObject({
          GRAFANA_TOKEN: 'secret://team/GRAFANA_TOKEN',
          ANTHROPIC_API_KEY: 'secret://runner/ANTHROPIC_API_KEY'
        })
        // Each provider key goes only to its own provider, though Pi reaches four.
        expect(registry).toEqual({
          'secret://team/GRAFANA_TOKEN': { value: planted, hosts: ['grafana.example.com'] },
          'secret://runner/ANTHROPIC_API_KEY': { value: 'sk-ant-runner-key-planted', hosts: ['api.anthropic.com'] }
        })
        expect(registryFile).toBe(`${harnessHome}/.cache/kitman/step-secrets/attempt-1/registry.json`)
        expect(settings).toMatchObject({
          filesystem: { denyRead: expect.arrayContaining([registryFile.slice(0, registryFile.lastIndexOf('/'))]) }
        })
        expect(encodeUnknownJsonStringSync(launched(core))).not.toMatch(/glsa_planted|sk-ant-runner-key-planted/)
        expect(encodeUnknownJsonStringSync(settings)).not.toContain(planted)

        yield* core.report('t1', 'done')
        yield* Fiber.join(attempt)
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live(
    "swaps a reference only at its Secret's host, and records each refusal once, without a value, as the attempt ends",
    () =>
      Effect.gen(function* () {
        const core = fakeCore({ holdsTurn: true })
        const refusals: unknown[] = []

        const attempt = yield* Effect.forkChild(
          execute(
            core,
            withLaunch(grafana, {
              sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) },
              recordRefusal: refusal => Effect.sync(() => void refusals.push(refusal))
            })
          )
        )

        yield* core.answered('terminal.send')
        const filter = secretFilter(argvOf(core)[4] ?? '')

        const send = (host: string) =>
          Effect.promise(() =>
            Promise.resolve(
              // SAFETY: the filter reads only these fields of srt's request info.
              filter(
                new Request(`https://${host}/api/search`, {
                  headers: { authorization: 'Bearer secret://team/GRAFANA_TOKEN' }
                }),
                { target: { host, port: 443 }, scheme: 'https', requestTarget: '/api/search' } as never
              )
            )
          )

        expect(yield* send('grafana.example.com')).toEqual({
          action: 'allow',
          setHeaders: [['authorization', `Bearer ${planted}`]]
        })

        for (const _ of [1, 2, 3])
          expect(yield* send('evil.example.com')).toMatchObject({ action: 'deny', status: 403 })

        yield* core.report('t1', 'done')
        yield* Fiber.join(attempt)

        // Read as the scope closed, though the watcher's next tick never came.
        expect(refusals).toEqual([
          {
            reference: 'secret://team/GRAFANA_TOKEN',
            host: 'evil.example.com',
            reason: 'The Secret may be sent only to grafana.example.com.'
          }
        ])
        expect(encodeUnknownJsonStringSync(refusals)).not.toContain(planted)
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('records a refused tunnel, and revokes a reference Kitman says was replaced', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const core = fakeCore({ holdsTurn: true })
      const refusals: unknown[] = []
      const submitted = yield* Ref.make(false)

      const attempt = yield* Effect.forkChild(
        execute(
          core,
          withLaunch(grafana, {
            settled: Ref.get(submitted),
            sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) },
            recordRefusal: refusal => Effect.sync(() => void refusals.push(refusal)),
            revokedSecrets: Effect.succeed(['GRAFANA_TOKEN'])
          })
        )
      )

      yield* core.answered('terminal.send')
      const registryFile = argvOf(core)[4] ?? ''
      const refusal = { host: 'git.example.com:22', reason: 'A tunnel Kitman cannot see into is refused.' }

      yield* fs.writeFileString(`${registryFile}.refused`, `${encodeUnknownJsonStringSync(refusal)}\n`)
      yield* Effect.sleep('1500 millis')
      expect(refusals).toEqual([refusal])
      expect(decodeJsonStringSync(yield* fs.readFileString(registryFile))).toEqual({})

      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')
      yield* Fiber.join(attempt)
      expect(yield* fs.exists(registryFile)).toBe(false)
    }).pipe(Effect.provide(BunServices.layer))
  )

  /** Runs a Claude Code Step with `secrets` in an Environment that no agent can start in, on a Runner with a key. */
  const ranInEnvironment = (
    { forge, ...launch }: Partial<AgentBackendRequest['launch']> & { readonly forge?: AgentForgeAccess },
    overrides: Partial<AgentBackendRequest> = {},
    memory = makeInMemoryEngine(),
    core = fakeCore()
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const engine = Context.get(yield* Layer.build(memory.layer), Engine)
      const directory = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${directory}/herdr-core`, '\u007FELF', { mode: 0o755 })

      const environments: StepEnvironments = {
        engine,
        files: engineFiles(directory, 'runner-1'),
        environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
        certificate: Effect.succeed('certificate of runner-1'),
        harnesses: () =>
          Effect.succeed({
            mounts: [{ source: `${directory}/harnesses`, target: '/opt/kitman' }],
            env: {},
            harnesses: { claude: { version: '2.0.0', program: '/opt/kitman/claude' } },
            kitman: '/opt/kitman/kitman'
          }),
        budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * 1024 ** 3 }),
        image: kitmanTestImage
      }

      const configDir = `${directory}/config`
      yield* fs.makeDirectory(configDir)

      const outcome = yield* executeWith(
        core,
        withLaunch(
          {
            brief: { ...brief, harness: 'claude' },
            session: {
              id: 'session-1',
              configDir,
              workspaceRestored: false,
              ...(forge === undefined ? undefined : { forge })
            },
            ...launch
          },
          {
            workspace: { path: yield* fs.makeTempDirectoryScoped() },
            sandbox: { backend: 'vm', policy: srtPolicy({ hosts: [] }) },
            executionTimeoutMs: 1_000,
            ...overrides
          }
        ),
        { sandboxBackends: ['vm'], environments }
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { PATH: directory, ANTHROPIC_API_KEY: 'sk-ant-runner-key-planted' } })
          )
        )
      )

      return { memory, outcome, home: yield* fs.readFileString(`${configDir}/home/.claude.json`) }
    }).pipe(Effect.scoped)

  it.live('records a command that its Environment had no memory for, once for its processes, and goes on', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernel()
      const core = fakeCore({ holdsTurn: true })
      const recorded = yield* Queue.unbounded<CommandOutOfMemory>()
      const submitted = yield* Ref.make(false)

      const attempt = yield* Effect.forkChild(
        ranInEnvironment(
          {},
          {
            executionTimeoutMs: 30_000,
            settled: Ref.get(submitted),
            recordOutOfMemory: ended => Effect.asVoid(Queue.offer(recorded, ended))
          },
          makeInMemoryEngine({ run: kernel.run }),
          core
        )
      )

      yield* core.answered('terminal.send')
      yield* kernel.end({
        pid: 200,
        name: 'node',
        command: 'node /usr/bin/tsc --token ghp_0123456789abcdefghijABCDEFGHIJ012345'
      })
      yield* kernel.end({ pid: 201, name: 'node', command: 'node worker.js' })
      const { command, memoryMib } = yield* Queue.take(recorded)

      expect(memoryMib).toBe(2048)
      expect(command).toContain('node /usr/bin/tsc')
      expect(command).not.toContain('ghp_0123456789')
      expect(attempt.pollUnsafe()).toBeUndefined()

      yield* Ref.set(submitted, true)
      yield* core.report('t1', 'done')
      expect(yield* Fiber.join(attempt)).toMatchObject({ outcome: { status: 'settled' } })
      expect(yield* Queue.size(recorded)).toBe(0)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('records a command ended for memory just before its Step settled', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernel({ watchedAfter: '1 second' })
      const core = fakeCore({ holdsTurn: true })
      const recorded: CommandOutOfMemory[] = []

      const attempt = yield* Effect.forkChild(
        ranInEnvironment(
          {},
          {
            executionTimeoutMs: 30_000,
            settled: Effect.succeed(true),
            recordOutOfMemory: ended => Effect.sync(() => void recorded.push(ended))
          },
          makeInMemoryEngine({ run: kernel.run }),
          core
        )
      )

      yield* core.answered('terminal.send')
      yield* kernel.end({ pid: 200, name: 'node', command: 'node /usr/bin/tsc' })
      yield* core.report('t1', 'done')

      expect(yield* Fiber.join(attempt)).toMatchObject({ outcome: { status: 'settled' } })
      expect(recorded).toEqual([{ command: 'node /usr/bin/tsc', memoryMib: 2048 }])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('gives a Step back whose Harness was ended for memory, with the memory it had, and records no command', () =>
    Effect.gen(function* () {
      const kernel = makeFakeKernel()
      const core = fakeCore({ holdsTurn: true })
      const recorded: CommandOutOfMemory[] = []

      const attempt = yield* Effect.forkChild(
        ranInEnvironment(
          {},
          {
            executionTimeoutMs: 30_000,
            settled: Effect.succeed(false),
            recordOutOfMemory: ended => Effect.sync(() => void recorded.push(ended))
          },
          makeInMemoryEngine({ run: kernel.run }),
          core
        )
      )

      yield* core.answered('terminal.send')
      yield* kernel.end({ pid: 100_001, name: 'claude', command: '/opt/kitman/claude' })
      yield* core.exit('t1')

      expect((yield* Fiber.join(attempt)).outcome).toEqual({
        status: 'unreported',
        reason: 'environment_lost: its Harness ran out of memory with 2 GiB',
        outOfMemoryMib: 2048
      })
      expect(recorded).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('gives a Step back whose VM the machine ended for memory, with the memory it had', () =>
    Effect.gen(function* () {
      const memory = makeInMemoryEngine()
      const core = fakeCore({ holdsTurn: true })

      const attempt = yield* Effect.forkChild(
        ranInEnvironment({}, { executionTimeoutMs: 30_000, settled: Effect.succeed(false) }, memory, core)
      )

      yield* core.answered('terminal.send')
      yield* memory.kill('environment-1', 'out_of_memory')
      yield* core.exit('t1')

      expect((yield* Fiber.join(attempt)).outcome).toMatchObject({ status: 'unreported', outOfMemoryMib: 2048 })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("has Egress swap the Runner's key at Anthropic's API alone, and the Step's Secrets at their own hosts", () =>
    Effect.gen(function* () {
      const { memory, home } = yield* ranInEnvironment({
        secrets: { GRAFANA_TOKEN: planted },
        secretDestinations: grafana.secretDestinations
      })

      expect(memory.secretsGiven[0]).toEqual({
        'secret://runner/step-attempt-1': { value: 'ksa1.credential', hosts: ['kitman.test'] },
        'secret://runner/ANTHROPIC_API_KEY': { value: 'sk-ant-runner-key-planted', hosts: ['api.anthropic.com'] },
        'secret://team/GRAFANA_TOKEN': { value: planted, hosts: ['grafana.example.com'] }
      })
      // Claude Code asks about a key it was not told to use, by the end of what it holds.
      expect(home).toContain('secret://runner/ANTHROPIC_API_KEY'.slice(-20))
      expect(home).not.toContain('planted')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("has Egress swap the reference to an agent's forge there alone, and gives it each renewed token", () =>
    Effect.gen(function* () {
      const reference = 'secret://forge/github'
      const hosts = ['github.com', 'api.github.com']
      const memory = makeInMemoryEngine()

      yield* ranInEnvironment(
        {
          forge: {
            reference,
            entry: { value: 'first', hosts },
            env: { GH_TOKEN: reference },
            renewing: hold => Effect.andThen(hold(reference, { value: 'second', hosts }), Effect.never)
          },
          preflight: () =>
            Effect.suspend(() => (memory.secretsGiven.length > 1 ? Effect.void : Effect.fail('not renewed'))).pipe(
              Effect.retry({ schedule: Schedule.spaced('20 millis'), times: 100 }),
              Effect.orDie
            )
        },
        {},
        memory
      )

      const given = memory.secretsGiven.map(secrets => secrets[reference])

      // Idling the Run's Environment clears its secrets after the renewed token is given.
      expect([given[0], given.at(-2), given.at(-1)]).toEqual([
        { value: 'first', hosts },
        { value: 'second', hosts },
        undefined
      ])
      expect(memory.secretsGiven.at(-1)).toEqual({})
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('tells Kitman MCP that the Step is in an Environment', () =>
    Effect.gen(function* () {
      const started: (readonly string[])[] = []

      yield* ranInEnvironment({
        preflight: ({ args }) => Effect.sync(() => void started.push(args))
      })

      expect(started).toEqual([expect.arrayContaining(['KITMAN_STEP_SANDBOX=vm'])])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("gives a Step in an Environment its own key in the place of the Runner's", () =>
    Effect.gen(function* () {
      const { memory } = yield* ranInEnvironment({
        secrets: { ANTHROPIC_API_KEY: planted },
        secretDestinations: { ANTHROPIC_API_KEY: { scope: 'team', hosts: ['api.anthropic.com'], version: 'v1' } }
      })

      expect(memory.secretsGiven[0]).toEqual({
        'secret://runner/step-attempt-1': { value: 'ksa1.credential', hosts: ['kitman.test'] },
        'secret://team/ANTHROPIC_API_KEY': { value: planted, hosts: ['api.anthropic.com'] }
      })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('records what Egress refused of an Environment because of a Secret, once each, and without a value', () =>
    Effect.gen(function* () {
      const refusals: unknown[] = []
      const memory = makeInMemoryEngine()

      const refused = {
        reason: 'secret_refused',
        reference: 'secret://team/GRAFANA_TOKEN',
        host: 'evil.example.com',
        port: 443,
        detail: 'The Secret may be sent only to grafana.example.com.'
      } as const

      yield* ranInEnvironment(
        {
          secrets: { GRAFANA_TOKEN: planted },
          secretDestinations: grafana.secretDestinations,
          preflight: () =>
            Effect.forEach(
              [
                refused,
                refused,
                { ...refused, reason: 'secret_not_in_header', host: undefined, port: 5432, detail: 'It was not HTTP.' }
              ] as const,
              ({ host, ...refusal }) =>
                memory.refuse('environment-1', { ...refusal, ...(host === undefined ? undefined : { host }) }),
              { discard: true }
            )
        },
        { recordRefusal: refusal => Effect.sync(() => void refusals.push(refusal)) },
        memory
      )

      expect(refusals).toEqual([
        {
          reference: 'secret://team/GRAFANA_TOKEN',
          host: 'evil.example.com',
          reason: 'The Secret may be sent only to grafana.example.com.'
        },
        { reference: 'secret://team/GRAFANA_TOKEN', host: 'an unnamed host at port 5432', reason: 'It was not HTTP.' }
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live(
    'passes attempt.workspaceId and appends Postgres environmentNotice to session.notes on new and resumed Steps',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        const runWithPostgres = (options: {
          readonly expectsPostgres?: boolean
          readonly withSnapshotPostgres?: boolean
          readonly resumed?: boolean
        }) =>
          Effect.gen(function* () {
            const seenOwners: { workspaceId: string; repoBindingId: string }[] = []
            const memory = makeInMemoryEngine({ run: () => Effect.succeed({ exitCode: 0 }) })
            const engine = Context.get(yield* Layer.build(memory.layer), Engine)
            const directory = yield* fs.makeTempDirectoryScoped()
            yield* fs.writeFileString(`${directory}/herdr-core`, '\u007FELF', { mode: 0o755 })
            yield* fs.makeDirectory(`${directory}/harnesses`)
            const configDir = `${directory}/config`
            yield* fs.makeDirectory(configDir)
            const core = fakeCore()
            const fakeHerdr = Context.get(yield* Layer.build(core.layer), HerdrCore)

            const seed = yield* engine.create({
              runnerId: 'runner-1',
              work: { kind: 'agent', runId: 'run-seed', workUnitId: 'seed', repoBindingId: undefined },
              image: kitmanTestImage,
              cpus: 2,
              memory: GiB.make(2)
            })

            yield* engine.start(seed.id)
            yield* engine.save(seed.id, '/snapshots/s1/snapshot')
            yield* engine.remove(seed.id)

            const originalOpen = stepEnvironmentModule.openStepEnvironment

            const spy = vi.spyOn(stepEnvironmentModule, 'openStepEnvironment').mockImplementation((envs, step) =>
              Effect.map(originalOpen(envs, step), opened => ({
                ...opened,
                core: fakeHerdr
              }))
            )

            yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))

            const snapshot = {
              revision: 'rev-1',
              lfsObjects: [] as const,
              ...(options.withSnapshotPostgres
                ? {
                    postgres: {
                      id: 'pg-1',
                      container: 'kitman-pg-1',
                      hostPort: 54321,
                      user: 'kitman',
                      password: 'pw'
                    }
                  }
                : undefined),
              file: '/snapshots/s1/snapshot',
              directory: '/snapshots/s1'
            }

            const environments: StepEnvironments = {
              engine,
              files: engineFiles(directory, 'runner-1'),
              environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
              certificate: Effect.succeed('certificate of runner-1'),
              harnesses: () =>
                Effect.succeed({
                  mounts: [{ source: `${directory}/harnesses`, target: '/opt/kitman' }],
                  env: {},
                  harnesses: { claude: { version: '2.0.0', program: '/opt/kitman/claude' } },
                  kitman: '/opt/kitman/kitman'
                }),
              budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * 1024 ** 3 }),
              image: kitmanTestImage,
              snapshots: owner => {
                seenOwners.push(owner)

                return {
                  find: () => Effect.succeed(snapshot),
                  withCheckout: true,
                  refused: () => Effect.void,
                  unusable: () => Effect.void,
                  used: () => Effect.void
                }
              }
            }

            const request = withLaunch(
              {
                brief: { ...brief, harness: 'claude' },
                session: {
                  id: 'session-1',
                  configDir,
                  workspaceRestored: options.resumed === true,
                  notes: ['existing note']
                }
              },
              {
                workspace: {
                  path: yield* fs.makeTempDirectoryScoped(),
                  repoBindingId: 'repo-1',
                  ...(options.expectsPostgres === true ? { expectsPostgres: true } : undefined)
                },
                sandbox: { backend: 'vm', policy: srtPolicy({ hosts: [] }) },
                executionTimeoutMs: 1_000
              }
            )

            yield* executeWith(
              core,
              {
                ...request,
                attempt: {
                  ...request.attempt,
                  attempt: { ...request.attempt.attempt, workspaceId: 'ws-99' }
                }
              },
              { sandboxBackends: ['vm'], environments }
            ).pipe(
              Effect.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { PATH: directory, ANTHROPIC_API_KEY: 'sk-ant-runner-key-planted' } })
                )
              )
            )

            return {
              seenOwners,
              sent: encodeUnknownJsonStringSync(sentTexts(core))
            }
          }).pipe(Effect.scoped)

        const readyNew = yield* runWithPostgres({ expectsPostgres: true, withSnapshotPostgres: true })
        expect(readyNew.seenOwners).toEqual([{ workspaceId: 'ws-99', repoBindingId: 'repo-1' }])
        expect(readyNew.sent).toContain('existing note')
        expect(readyNew.sent).toContain('POSTGRES_URL')
        expect(readyNew.sent).toContain('ready')

        const readyResumed = yield* runWithPostgres({
          expectsPostgres: true,
          withSnapshotPostgres: true,
          resumed: true
        })

        expect(readyResumed.sent).toContain('existing note')
        expect(readyResumed.sent).toContain('POSTGRES_URL')
        expect(readyResumed.sent).toContain('ready')

        const degraded = yield* runWithPostgres({ expectsPostgres: true, withSnapshotPostgres: false })
        expect(degraded.sent).toContain('existing note')
        expect(degraded.sent).toContain('no healthy Postgres')

        const undeclared = yield* runWithPostgres({ expectsPostgres: false, withSnapshotPostgres: true })
        expect(undeclared.sent).toContain('existing note')
        expect(undeclared.sent).not.toContain('POSTGRES_URL')
        expect(undeclared.sent).not.toContain('no healthy Postgres')
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.live("gives Claude Code in srt the Runner's CLAUDE_CODE_OAUTH_TOKEN unchanged, and no copy of a login", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* testHome
      const token = 'sk-ant-oat01-setup-token-planted'
      const copied = 'sk-ant-oat01-operator-access-token-planted'
      const core = fakeCore({ holdsTurn: true })

      yield* fs.makeDirectory(`${harnessHome}/.claude`, { recursive: true })
      yield* fs.writeFileString(
        `${harnessHome}/.claude/.credentials.json`,
        encodeUnknownJsonStringSync({
          claudeAiOauth: { accessToken: copied, refreshToken: 'operator-refresh', expiresAt: 4102444800000 }
        })
      )

      const attempt = yield* Effect.forkChild(
        runInHome(
          home,
          withLaunch(
            { brief: { ...brief, harness: 'claude' } },
            { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } }
          ),
          core
        ).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: token } })
          )
        )
      )

      yield* core.answered('terminal.send')

      const argv = argvOf(core)
      const secrets = argv.indexOf('--secrets')
      const registry = secrets === -1 ? {} : (readSecretRegistry(argv[secrets + 1] ?? '') ?? {})
      const files = Object.values(yield* homeFiles(home)).map(content => new TextDecoder().decode(content))

      expect(launched(core).env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: token })
      expect(keptNames(core)).toContain('CLAUDE_CODE_OAUTH_TOKEN')
      expect(Object.values(registry).map(entry => entry.value)).not.toEqual(
        expect.arrayContaining([expect.stringContaining('sk-ant-oat01')])
      )
      expect(files.join('\n')).not.toMatch(/claudeAiOauth|sk-ant-oat01|operator-refresh/)

      yield* core.report('t1', 'done')
      yield* Fiber.join(attempt)
    }).pipe(
      Effect.ensuring(
        Effect.flatMap(FileSystem.FileSystem, fs =>
          Effect.ignore(fs.remove(`${harnessHome}/.claude/.credentials.json`))
        )
      ),
      Effect.scoped,
      Effect.provide(BunServices.layer)
    )
  )

  const subscriptionToken = 'sk-ant-oat01-setup-token-planted'

  /** The launch, registry and config files of a Step of `harness` in srt, on a Runner whose environment adds `env`. */
  const srtStep = (
    harness: 'claude' | 'pi',
    env: Readonly<Record<string, string>>,
    launch: Parameters<typeof withLaunch>[0] = {}
  ) =>
    Effect.gen(function* () {
      const home = yield* testHome
      const core = fakeCore({ holdsTurn: true })

      const attempt = yield* Effect.forkChild(
        runInHome(
          home,
          withLaunch(
            { ...launch, brief: { ...brief, harness } },
            { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } }
          ),
          core
        ).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', ...env } })
          )
        )
      )

      yield* core.answered('terminal.send')

      const argv = argvOf(core)
      const at = argv.indexOf('--unopened')

      const step = {
        env: terminalEnv(core),
        kept: keptNames(core),
        launch: encodeUnknownJsonStringSync(launched(core)),
        registry: readSecretRegistry(argv[4] ?? '') ?? {},
        unopened: at === -1 ? [] : (argv[at + 1] ?? '').split(','),
        files: Object.values(yield* homeFiles(home)).map(content => new TextDecoder().decode(content))
      }

      yield* core.report('t1', 'done')
      yield* Fiber.join(attempt)

      return step
    })

  it.live(
    "leaves Anthropic's TLS unopened for Claude Code in srt with a subscription, and gives it no other login",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        yield* fs.makeDirectory(harnessHome, { recursive: true })
        yield* fs.writeFileString(`${harnessHome}/.claude.json`, '{"primaryApiKey":"sk-ant-api03-planted"}')

        const step = yield* srtStep('claude', { CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken })

        expect(step.unopened).toEqual(expect.arrayContaining(['*.anthropic.com', 'claude.ai']))
        // A stored key's placeholder could not be swapped in TLS the proxy does not open.
        expect(step.registry).toEqual({})
        expect(step.files.join('\n')).not.toContain('primaryApiKey')
      }).pipe(
        Effect.ensuring(
          Effect.flatMap(FileSystem.FileSystem, fs => Effect.ignore(fs.remove(`${harnessHome}/.claude.json`)))
        ),
        Effect.scoped,
        Effect.provide(BunServices.layer)
      )
  )

  it.live.each([
    ['alone', {}],
    ['beside a subscription', { CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken }]
  ] as const)('gives Claude Code in srt only the reference of an API key set %s, for its proxy to swap', ([, env]) =>
    Effect.gen(function* () {
      const step = yield* srtStep('claude', { ANTHROPIC_API_KEY: 'sk-ant-api03-planted', ...env })

      expect(step.env).toMatchObject({ ANTHROPIC_API_KEY: 'secret://runner/ANTHROPIC_API_KEY' })
      expect(step.kept).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
      expect(step.launch).not.toMatch(/sk-ant-oat01|sk-ant-api03/)
      expect(step.registry).toEqual({
        'secret://runner/ANTHROPIC_API_KEY': { value: 'sk-ant-api03-planted', hosts: ['api.anthropic.com'] }
      })
      expect(step.unopened).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("takes a Step's own API key Secret over the Runner's subscription", () =>
    Effect.gen(function* () {
      const step = yield* srtStep(
        'claude',
        { CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken },
        {
          secrets: { ANTHROPIC_API_KEY: 'sk-ant-api03-planted' },
          secretDestinations: { ANTHROPIC_API_KEY: { scope: 'team', hosts: ['api.anthropic.com'], version: 'v1' } }
        }
      )

      expect(step.env).toMatchObject({ ANTHROPIC_API_KEY: 'secret://team/ANTHROPIC_API_KEY' })
      expect(step.launch).not.toContain('sk-ant-oat01')
      expect(step.unopened).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives a Pi Step in srt nothing of a Claude subscription', () =>
    Effect.gen(function* () {
      const step = yield* srtStep('pi', { CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken })

      expect(step.kept).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
      expect([step.launch, ...step.files].join('\n')).not.toContain('sk-ant-oat01')
      expect(step.registry).toEqual({})
      expect(step.unopened).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  // herdr-core's own environment may hold the token, so a Step that may not have it gets it blank.
  it.live.each([
    ['claude', {}, { CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken }],
    ['claude', { ANTHROPIC_API_KEY: 'k' }, { ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: '' }],
    ['pi', {}, { CLAUDE_CODE_OAUTH_TOKEN: '' }],
    ['codex', {}, { CLAUDE_CODE_OAUTH_TOKEN: '' }]
  ] as const)('gives a host Step of %s with %o in the Runner a subscription only as %o', ([harness, env, expected]) =>
    Effect.gen(function* () {
      const core = fakeCore()

      yield* execute(core, withLaunch({ brief: { ...brief, harness } })).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken, ...env }
            })
          )
        )
      )

      expect(terminalEnv(core)).toMatchObject(expected)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('while subscription logins are blocked', () => {
    const policies = { subscriptions: { level: 'workspace' } } as const
    const bothLogins = { ANTHROPIC_API_KEY: 'sk-ant-api03-planted', CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken }

    it.live('starts no agent on a Runner with only a subscription, and names the policy and its level', () =>
      Effect.gen(function* () {
        for (const backend of ['host', 'srt'] as const) {
          const core = fakeCore()

          const outcome = yield* execute(
            core,
            withLaunch(
              { brief: { ...brief, harness: 'claude' }, policies },
              { sandbox: { backend, policy: srtPolicy({ hosts: [] }) } }
            )
          ).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken } })
            )
          )

          expect(outcome).toMatchObject({
            status: 'failed',
            reason: 'subscriptions_blocked',
            summary: expect.stringContaining('blocked by the Workspace (policy "subscriptions")')
          })
          expect(callsTo(core, 'terminal.run')).toEqual([])
        }
      })
    )

    it.live(
      'signs the owner’s own Step in with the API key on a Runner with both, and never with the subscription',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const config = `${harnessHome}/.claude.json`

          yield* fs.makeDirectory(harnessHome, { recursive: true })
          yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(config)))

          const start = (core: FakeCore, launch: Partial<AgentBackendRequest['launch']> = {}) =>
            execute(core, withLaunch({ brief: { ...brief, harness: 'claude' }, policies, ...launch })).pipe(
              Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', ...bothLogins } })))
            )

          const answers = Effect.map(fs.readFileString(config), decodeJsonStringSync)
          const unapproved = fakeCore()

          yield* fs.writeFileString(config, '{}')
          expect(yield* start(unapproved)).toMatchObject({ status: 'failed', reason: 'subscriptions_blocked' })
          expect(callsTo(unapproved, 'terminal.run')).toEqual([])

          const ownKey = 'sk-ant-api03-planted-for-the-step'
          const own = fakeCore()

          yield* start(own, {
            secrets: { ANTHROPIC_API_KEY: ownKey },
            secretDestinations: { ANTHROPIC_API_KEY: { scope: 'team', hosts: ['api.anthropic.com'], version: 'v1' } }
          })
          expect(terminalEnv(own)).toMatchObject({ ANTHROPIC_API_KEY: ownKey, CLAUDE_CODE_OAUTH_TOKEN: '' })
          expect(yield* answers).toMatchObject({ customApiKeyResponses: { approved: [ownKey.slice(-20)] } })

          yield* fs.writeFileString(
            config,
            encodeUnknownJsonStringSync({
              customApiKeyResponses: { approved: [bothLogins.ANTHROPIC_API_KEY.slice(-20)], rejected: [] }
            })
          )

          const core = fakeCore()

          yield* start(core)

          expect(terminalEnv(core)).toMatchObject({
            ANTHROPIC_API_KEY: 'sk-ant-api03-planted',
            CLAUDE_CODE_OAUTH_TOKEN: ''
          })

          const step = yield* srtStep('claude', bothLogins, { policies })

          expect(step.env).toMatchObject({ ANTHROPIC_API_KEY: 'secret://runner/ANTHROPIC_API_KEY' })
          expect(step.kept).not.toContain('CLAUDE_CODE_OAUTH_TOKEN')
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('leaves every account’s login out of the copy a Pi Step gets, and keeps its keys', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const file = `${harnessHome}/.pi/agent/auth.json`

        yield* fs.makeDirectory(`${harnessHome}/.pi/agent`, { recursive: true })
        yield* fs.writeFileString(
          file,
          encodeUnknownJsonStringSync({
            'openai-codex': { type: 'oauth', access: 'chatgpt-planted', refresh: 'r', expires: 4102444800000 },
            groq: { type: 'api_key', key: 'gsk-planted' }
          })
        )

        const held = Effect.map(srtStep('pi', {}, { policies }), step =>
          Object.values(step.registry).map(({ value }) => value)
        )

        expect(yield* held.pipe(Effect.ensuring(Effect.ignore(fs.remove(file))))).toEqual(['gsk-planted'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.live('refuse a Claude subscription as a Secret on the host and in srt, before anything starts', () =>
    Effect.gen(function* () {
      for (const backend of ['host', 'srt'] as const) {
        const core = fakeCore()

        const outcome = yield* execute(
          core,
          withLaunch(
            {
              secrets: { CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken },
              secretDestinations: {
                CLAUDE_CODE_OAUTH_TOKEN: { scope: 'team', hosts: ['api.anthropic.com'], version: 'v1' }
              }
            },
            { sandbox: { backend, policy: srtPolicy({ hosts: [] }) } }
          )
        )

        expect(outcome).toMatchObject({ status: 'failed', reason: 'secret_name_reserved' })
        expect(callsTo(core, 'terminal.run')).toEqual([])
      }
    })
  )

  /** Each Harness's operator logins, holding planted tokens, and the files its agent reads them from in srt. */
  const decodeSettings = Schema.decodeUnknownEffect(
    Schema.fromJsonString(
      Schema.Struct({
        network: Schema.Struct({ allowedDomains: Schema.Array(Schema.String) }),
        filesystem: Schema.Struct({ allowRead: Schema.Array(Schema.Unknown) })
      })
    )
  )

  const operatorLogins = {
    claude: {
      operator: {
        '.claude/.credentials.json': {
          claudeAiOauth: { accessToken: 'sk-ant-oat01-PLANTED-c', refreshToken: 'PLANTED-r', expiresAt: 4102444800000 }
        },
        // Where its `/login` keeps a Console API key, off macOS.
        '.claude.json': {
          primaryApiKey: 'sk-ant-api03-PLANTED-g',
          hasCompletedOnboarding: true,
          mcpServers: {
            tracker: { type: 'http', url: 'https://mcp.example', headers: { Authorization: 'PLANTED-s' } }
          },
          projects: { '/work': { mcpServers: { local: { command: 'srv', env: { TOKEN: 'PLANTED-p' } } } } }
        }
      },
      read: ['global-config/.claude.json'],
      reaches: []
    },
    pi: {
      operator: {
        '.pi/agent/auth.json': {
          anthropic: { type: 'oauth', access: 'sk-ant-oat01-PLANTED-a', refresh: 'PLANTED-r', expires: 4102444800000 },
          openai: { type: 'api_key', key: 'sk-proj-PLANTED-k', env: { AWS_SECRET_ACCESS_KEY: 'PLANTED-e' } },
          // pi reads the key from the credential's own `env`.
          xai: { type: 'api_key', key: '$XAI_KEY', env: { XAI_KEY: 'xai-PLANTED-x' } }
        },
        '.pi/agent/models.json': {
          providers: { corp: { baseUrl: 'https://llm.corp.example/v1', apiKey: 'PLANTED-m' } }
        }
      },
      read: ['agent/auth.json', 'agent/models.json'],
      reaches: ['llm.corp.example']
    },
    opencode: {
      operator: {
        '.local/share/opencode/auth.json': {
          anthropic: { type: 'oauth', access: 'sk-ant-oat01-PLANTED-o', refresh: 'PLANTED-r', expires: 4102444800000 },
          opencode: { type: 'api', key: 'PLANTED-z' }
        }
      },
      read: ['data/opencode/auth.json'],
      reaches: []
    }
  }

  it.live.each(['claude', 'pi', 'opencode'] as const)(
    'gives %s in srt only placeholders in the login files its agent reads, their tokens only in the registry',
    harness =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* testHome
        const { operator, read, reaches } = operatorLogins[harness]
        const core = fakeCore({ holdsTurn: true })

        for (const [file, content] of Object.entries(operator)) {
          yield* fs.makeDirectory(`${harnessHome}/${file.split('/').slice(0, -1).join('/')}`, { recursive: true })
          yield* fs.writeFileString(`${harnessHome}/${file}`, encodeUnknownJsonStringSync(content))
        }

        const attempt = yield* Effect.forkChild(
          runInHome(
            home,
            withLaunch(
              { brief: { ...brief, harness } },
              { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } }
            ),
            core
          )
        )

        yield* core.answered('terminal.send')

        const registry = readSecretRegistry(argvOf(core)[4] ?? '') ?? {}

        // What the agent finds when it reads its login files.
        const logins = yield* Effect.forEach(read, file => fs.readFileString(`${home}/${file}`))
        const references = logins.flatMap(secretReferencesIn)

        expect(logins.join('\n')).not.toContain('PLANTED')
        expect(Object.values(yield* homeFiles(home)).map(bytes => new TextDecoder().decode(bytes))).not.toContainEqual(
          expect.stringContaining('PLANTED')
        )
        expect(encodeUnknownJsonStringSync(launched(core))).not.toContain('PLANTED')
        expect(references.length).toBeGreaterThan(0)
        // The operator's own global config stays unreadable; the agent reads its copy.
        const settings = yield* decodeSettings(yield* fs.readFileString(argvOf(core)[2] ?? ''))

        expect(settings.filesystem.allowRead).not.toContain('~/.claude.json')
        // A custom provider's host is on the network allowlist, so its placeholder reaches the proxy.
        expect(settings.network.allowedDomains).toEqual(expect.arrayContaining(reaches))

        // Each placeholder stands for a token the proxy swaps in, only toward its provider's hosts.
        for (const reference of references) {
          expect(registry[reference]?.value).toContain('PLANTED')
          expect(registry[reference]?.hosts.length).toBeGreaterThan(0)
        }

        yield* core.report('t1', 'done')
        yield* Fiber.join(attempt)
      }).pipe(
        Effect.ensuring(
          Effect.flatMap(FileSystem.FileSystem, fs =>
            Effect.forEach(Object.keys(operatorLogins[harness].operator), file =>
              Effect.ignore(fs.remove(`${harnessHome}/${file}`))
            )
          )
        ),
        Effect.scoped,
        // A Runner host signed in to Claude by environment would hand on that login instead.
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: Object.fromEntries(
              Object.entries(runnerEnvironment()).filter(([name]) => !claudeLoginNames.includes(name))
            )
          })
        ),
        Effect.provide(BunServices.layer)
      )
  )

  it.live('refuse a Secret named for a thread budget variable, on every backend, before anything starts', () =>
    Effect.gen(function* () {
      for (const backend of ['host', 'srt', 'docker'] as const) {
        const core = fakeCore()

        const outcome = yield* execute(
          core,
          withLaunch(
            {
              secrets: { GOMAXPROCS: planted },
              secretDestinations: { GOMAXPROCS: { scope: 'team', hosts: ['grafana.example.com'], version: 'v1' } }
            },
            { sharedRunner: backend !== 'host', sandbox: { backend, policy: srtPolicy({ hosts: [] }) } }
          ),
          backend === 'docker' ? fakeContainers().containers : undefined
        )

        expect(outcome).toMatchObject({ status: 'failed', reason: 'secret_name_reserved' })
        expect(encodeUnknownJsonStringSync(outcome)).toContain('GOMAXPROCS name a thread budget variable')
        expect(callsTo(core, 'terminal.run')).toEqual([])
      }
    })
  )

  it.live('refuse a Secret that names no host, on every backend, before anything starts', () =>
    Effect.gen(function* () {
      for (const backend of ['host', 'srt'] as const) {
        const core = fakeCore()

        const outcome = yield* execute(
          core,
          withLaunch(
            {
              secrets: { GRAFANA_TOKEN: planted },
              secretDestinations: { GRAFANA_TOKEN: { scope: 'team', hosts: [], version: 'v1' } }
            },
            { sandbox: { backend, policy: srtPolicy({ hosts: [] }) } }
          )
        )

        expect(outcome).toMatchObject({ status: 'failed', reason: 'secret_hosts_missing' })
        expect(encodeUnknownJsonStringSync(outcome)).toContain('kitman secret set <name> --host <host>')
        expect(callsTo(core, 'terminal.run')).toEqual([])
      }
    })
  )

  it.live('refuse a Secret for a database in a sandbox, before anything starts', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      const outcome = yield* execute(
        core,
        withLaunch(
          {
            secrets: { DB_PASSWORD: planted },
            secretDestinations: { DB_PASSWORD: { scope: 'team', hosts: ['db.example.com:5432'], version: 'v1' } }
          },
          { sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } }
        )
      )

      expect(outcome).toMatchObject({ status: 'failed', reason: 'secret_not_in_header' })
      expect(encodeUnknownJsonStringSync(outcome)).toContain('DB_PASSWORD may be sent to db.example.com:5432')
      expect(callsTo(core, 'terminal.run')).toEqual([])
    })
  )

  it.live('reach a docker Step on an open network only through the proxy that swaps them', ctx =>
    Effect.gen(function* () {
      if (!unixSocketsAllowed) return ctx.skip()
      const docker = fakeContainers()

      const outcome = yield* execute(
        fakeCore(),
        withLaunch(grafana, { sharedRunner: true, sandbox: { backend: 'docker', policy: srtPolicy('open') } }),
        docker.containers
      )

      const [proxy, agent] = runs(docker.calls)

      expect(outcome).toEqual({ status: 'settled' })
      expect(proxy?.command).toEqual(['bun', '/kitman/egress-proxy.ts', '--relay', '/kitman/proxy.sock'])
      expect(agent).toMatchObject({
        network: 'kitman-agent-net-attempt-1',
        env: { HTTPS_PROXY: 'http://kitman-egress:3128' }
      })
      expect(encodeUnknownJsonStringSync(docker.calls)).not.toContain(planted)
    })
  )

  it.live("fail a docker Step whose egress container cannot reach the Runner's proxy, before the Harness starts", ctx =>
    Effect.gen(function* () {
      if (!unixSocketsAllowed) return ctx.skip()
      const core = fakeCore()

      const outcome = yield* execute(
        core,
        withLaunch(grafana, {
          sharedRunner: true,
          sandbox: { backend: 'docker', policy: srtPolicy({ hosts: ['grafana.example.com'] }) }
        }),
        fakeContainers({ secretProxyReached: false }).containers
      )

      expect(outcome).toMatchObject({ status: 'failed', reason: 'secret_proxy_unavailable' })
      expect(callsTo(core, 'terminal.run')).toEqual([])
    })
  )
})

describe('herdr-core Agent Backend Kit setup', () => {
  it.live.each(['claude', 'codex'] as const)(
    "writes every layer's Kit setup into the %s home, the nearer layer's skill winning",
    harness =>
      Effect.gen(function* () {
        const home = yield* testHome

        expect(yield* runInHome(home, kitLaunch(harness))).toEqual({ status: 'settled' })
        expect(yield* homeFiles(home)).toEqual(asBytes({ ...expectedKitFiles[harness], ...loadableKitmanSkill }))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('points Claude Code at the home: its skills, CLAUDE.md, Kit MCP config and each plugin directory', () =>
    Effect.gen(function* () {
      const home = yield* testHome
      const core = fakeCore()

      yield* runInHome(home, kitLaunch('claude'), core)

      expect(harnessArgs(core)).toEqual([
        '--setting-sources',
        'project,local',
        '--settings',
        claudeSettings,
        '--no-chrome',
        '--dangerously-skip-permissions',
        '--tools',
        `${claudeTools},Skill`,
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"]}}}',
        `${home}/.mcp.json`,
        '--add-dir',
        home,
        '--plugin-dir',
        `${home}/plugins/lint`,
        '--append-system-prompt-file',
        `${home}/kitman-brief.md`
      ])
      expect(terminalEnv(core)).toMatchObject({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    ['claude', 'plugins/kitman-hooks', ['--plugin-dir']],
    ['codex', 'codex-marketplace/plugins/kitman-hooks', ['-c', 'plugins."kitman-hooks@kitman".enabled=true']]
  ] as const)(
    "loads a Kit's own hooks into %s as a Kitman plugin, and reports the permissions and settings it cannot apply",
    ([harness, plugin, flags]) =>
      Effect.gen(function* () {
        const home = yield* testHome
        const core = fakeCore()
        const logged: unknown[] = []

        yield* runInHome(home, kitLaunch(harness, [guardKit]), core).pipe(capturingLogs(logged))

        const files = yield* homeFiles(home)

        expect(decodeJsonStringSync(new TextDecoder().decode(files[`${plugin}/hooks/hooks.json`]))).toEqual({
          hooks: {
            PreToolUse: [{ hooks: [{ type: 'command', command: "'guard' '--deny' 'it'\\''s secret'", timeout: 2 }] }]
          }
        })
        expect(harnessArgs(core)).toEqual(
          expect.arrayContaining([...flags, ...(harness === 'claude' ? [`${home}/${plugin}`] : [])])
        )
        expect(logged.flat()).toEqual(
          expect.arrayContaining([
            "Kit @fixture/guard permission allow: a Runner's Harness takes no Kit permissions",
            "Kit @fixture/guard harness setting theme: a Runner's Harness takes no Kit settings"
          ])
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives Codex its Kit plugins, MCP servers, skills and instructions as -c overrides', () =>
    Effect.gen(function* () {
      const home = yield* testHome
      const core = fakeCore()

      yield* runInHome(home, kitLaunch('codex'), core)

      const args = harnessArgs(core)
      const overrides = args.flatMap((arg, index) => (args[index - 1] === '-c' ? [arg] : []))

      expect(overrides).toEqual(
        expect.arrayContaining([
          'mcp_servers.linear={ url = "https://mcp.linear.app/mcp", bearer_token_env_var = "LINEAR_TOKEN" }',
          'mcp_servers.notes={ command = "git", args = ["--version"] }',
          'marketplaces.kitman.source_type="local"',
          `marketplaces.kitman.source=${tomlInline(`${home}/codex-marketplace`)}`,
          'plugins."lint@kitman".enabled=true',
          `skills.config=[{ path = "${home}/skills/review/SKILL.md", enabled = true }, { path = "${home}/skills/tone/SKILL.md", enabled = true }]`,
          `developer_instructions=${tomlInline(`${instructionsBlock}\n\nDo the Task.`)}`
        ])
      )
      expect(args).toContain('--dangerously-bypass-hook-trust')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives OpenCode its instructions file and Kit MCP servers, and reports its Kit plugin unsupported', () =>
    Effect.gen(function* () {
      const home = yield* testHome
      const core = fakeCore()
      const logged: unknown[] = []

      yield* runInHome(home, kitLaunch('opencode'), core).pipe(capturingLogs(logged))

      const config = terminalEnv(core)?.OPENCODE_CONFIG_CONTENT

      expect(RuntimeType.isString(config) ? decodeJsonStringSync(config) : undefined).toMatchObject({
        mcp: {
          linear: {
            type: 'remote',
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: 'Bearer {env:LINEAR_TOKEN}' }
          },
          notes: { type: 'local', command: ['git', '--version'] }
        },
        instructions: [`${home}/AGENTS.md`],
        skills: { paths: [`${home}/skills`] }
      })
      expect(logged.flat()).toContain(
        'Kit @fixture/team-kit plugin lint: OpenCode installs plugins only from npm itself, so a Runner gives it no Kit plugins'
      )
      expect(Object.keys(yield* homeFiles(home)).filter(path => path.startsWith('plugins'))).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("appends Pi's instructions file to its system prompt and loads each Kit skill", () =>
    Effect.gen(function* () {
      const home = yield* testHome
      const core = fakeCore()

      yield* runInHome(home, kitLaunch('pi'), core)

      expect(harnessArgs(core)).toEqual(
        expect.arrayContaining([
          '--append-system-prompt',
          `${home}/AGENTS.md`,
          '--skill',
          `${home}/skills/review`,
          '--skill',
          `${home}/skills/tone`
        ])
      )
      expect(
        decodeJsonStringSync(yield* (yield* FileSystem.FileSystem).readFileString(`${home}/agent/mcp.json`))
      ).toMatchObject({
        mcpServers: {
          linear: { url: 'https://mcp.linear.app/mcp', headers: { Authorization: 'Bearer ${LINEAR_TOKEN}' } },
          notes: { command: 'git', args: ['--version'] }
        }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('writes no Kit setup for a tool-less Step', () =>
    Effect.gen(function* () {
      const home = yield* testHome
      const core = fakeCore()

      yield* runInHome(
        home,
        withLaunch({ brief: kitBrief('claude', [teamKit, workspaceKit], { toolless: true }), setupArchive }),
        core
      )

      expect(yield* homeFiles(home)).toEqual({})
      expect(harnessArgs(core)).toEqual([
        '--setting-sources',
        'project,local',
        '--settings',
        claudeSettings,
        '--no-chrome',
        '--dangerously-skip-permissions',
        '--tools',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"]}}}',
        '--append-system-prompt-file',
        `${home}/kitman-brief.md`
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    "keeps a Kit MCP server's Secret a reference in its config and a value only in the Harness's environment",
    () =>
      Effect.gen(function* () {
        const home = yield* testHome
        const core = fakeCore()

        yield* runInHome(home, kitLaunch('claude', [teamKit]), core)

        const files = yield* homeFiles(home)

        expect(new TextDecoder().decode(files['.mcp.json'])).toContain('"Authorization": "Bearer ${LINEAR_TOKEN}"')
        expect(terminalEnv(core)).toMatchObject({ LINEAR_TOKEN: linearToken })
        expect(Object.values(files).filter(bytes => new TextDecoder().decode(bytes).includes(linearToken))).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails before the Harness starts when a Kit MCP server needs a Secret with no value', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      expect(yield* execute(core, withLaunch({ brief: kitBrief('claude', [teamKit]), setupArchive }))).toEqual({
        status: 'failed',
        reason: 'kit_secret_missing',
        summary:
          'Kit @fixture/team-kit MCP server linear needs the Secret LINEAR_TOKEN, which has no value in this Team or its Workspace; set it with kitman secret set LINEAR_TOKEN'
      })
      expect(callsTo(core, 'terminal.run')).toHaveLength(0)
    })
  )

  it.live('fails before the Harness starts when a Kit stdio MCP command is not on the PATH', () =>
    Effect.gen(function* () {
      const core = fakeCore()

      expect(yield* execute(core, withLaunch({ brief: kitBrief('claude', [absentCommandKit]), setupArchive }))).toEqual(
        {
          status: 'failed',
          reason: 'kit_mcp_command_missing',
          summary:
            "Kit @fixture/absent-command MCP server ghost runs kitman-fixture-absent-mcp, which is not on the sandbox's PATH"
        }
      )
      expect(callsTo(core, 'terminal.run')).toHaveLength(0)
    })
  )

  it.live('fails before the Harness starts when a Kit stdio MCP command is a file that cannot run', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const core = fakeCore()
      const script = yield* fs.makeTempFileScoped({ prefix: 'kitman-not-executable-' })

      const kit: FixtureKit = {
        name: '@fixture/not-executable',
        version: '1.0.0',
        archive: {
          setup: {
            mcpServers: [{ name: 'stub', policy: 'recommended', transport: { kind: 'stdio', command: script } }]
          },
          files: {}
        }
      }

      const result = yield* execute(
        core,
        withLaunch({
          brief: kitBrief('claude', [kit]),
          setupArchive: () => encodeSetupArchive(kit.archive).pipe(Effect.orDie)
        })
      )

      expect(result).toEqual({
        status: 'failed',
        reason: 'kit_mcp_command_missing',
        summary: `Kit @fixture/not-executable MCP server stub runs ${script}, which is not on the sandbox's PATH`
      })
      expect(callsTo(core, 'terminal.run')).toHaveLength(0)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live.each([
    ['refuses', workspaceKit, 1, { status: 'failed', reason: 'kit_mcp_command_missing' }],
    ['starts', absentCommandKit, 0, { status: 'settled' }]
  ] as const)(
    "%s a Kit stdio MCP command by the Docker sandbox's PATH, not the Runner's",
    ([, kit, exitCode, outcome]) =>
      Effect.gen(function* () {
        const probes: (readonly string[])[] = []

        const containers: ContainerRunner = {
          ...fakeContainers().containers,
          exec: exec => Effect.sync(() => (probes.push(exec.command), { exitCode, output: '' }))
        }

        const input = withLaunch({ brief: kitBrief('claude', [kit]), setupArchive })

        const result = yield* execute(
          fakeCore(),
          { ...input, sharedRunner: true, sandbox: { backend: 'docker', policy: runnerAgentSandboxPolicy() } },
          containers
        )

        expect(result).toMatchObject(outcome)
        expect(probes.map(command => command.at(-1))).toEqual([
          kit.archive.setup.mcpServers?.[0]?.transport.kind === 'stdio'
            ? kit.archive.setup.mcpServers[0].transport.command
            : undefined
        ])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    "injects Kitman MCP with the Step's environment and tool-less mode beside @kitman-sh/software-engineering",
    () =>
      Effect.gen(function* () {
        const core = fakeCore()
        const preflights: Record<string, string>[] = []

        const preflight = (mcp: { readonly env: Readonly<Record<string, string>> }) =>
          Effect.sync(() => void preflights.push({ ...mcp.env }))

        yield* execute(core, withLaunch({ brief: kitBrief('claude', [kitmanLoops]), setupArchive, preflight }))
        yield* execute(
          fakeCore(),
          withLaunch({ brief: kitBrief('claude', [kitmanLoops], { toolless: true }), setupArchive, preflight })
        )

        expect(harnessArgs(core).slice(9, 11)).toEqual([
          '--mcp-config',
          '{"mcpServers":{"kitman":{"command":"kitman","args":["mcp","run"]}}}'
        ])
        expect(preflights).toEqual([
          {
            KITMAN_STEP_CREDENTIAL: 'ksa1.credential',
            KITMAN_API_URL: 'https://kitman.test',
            KITMAN_STEP_WORKSPACE: '/runner/worktree/task-1',
            KITMAN_STEP_SANDBOX: 'host',
            KITMAN_STEP_LOG_DIR: expect.stringMatching(/\/kitman-harness-[^/]+\/tmp$/u)
          },
          {
            KITMAN_STEP_CREDENTIAL: 'ksa1.credential',
            KITMAN_API_URL: 'https://kitman.test',
            KITMAN_STEP_WORKSPACE: '/runner/worktree/task-1',
            KITMAN_STEP_TOOLS: 'output'
          }
        ])
      })
  )

  it.live('leaves a skill its Agent does not list for the Step to load by name, and tells Kitman MCP where', () =>
    Effect.gen(function* () {
      const core = fakeCore()
      const preflights: Record<string, string>[] = []

      const preflight = (mcp: { readonly env: Readonly<Record<string, string>> }) =>
        Effect.sync(() => void preflights.push({ ...mcp.env }))

      yield* execute(
        core,
        withLaunch({ brief: kitBrief('claude', [kitmanLoops], { listedSkills: [] }), setupArchive, preflight })
      )

      expect(preflights[0]?.KITMAN_STEP_SKILLS_DIR).toMatch(/\/kitman-skills$/)
      expect(harnessArgs(core)).not.toContain('--add-dir')
      expect(harnessArgs(core)[harnessArgs(core).indexOf('--tools') + 1]).not.toContain('Skill')
    })
  )

  it.live(
    'names the loadable skills that fit the checkout in the brief, lists none of them, and has Kitman MCP put them first',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checkout-' })

        yield* fs.makeDirectory(`${checkout}/packages/api`, { recursive: true })
        yield* fs.writeFileString(
          `${checkout}/packages/api/package.json`,
          '{ "dependencies": { "effect": "4.1.2" }, "devDependencies": { "drizzle-orm": "1.0.0" } }'
        )
        yield* fs.writeFileString(`${checkout}/.gitlab-ci.yml`, 'stages: []\n')

        const fits = {
          'effect-ts': { dependencies: ['effect', '@effect/*'] },
          nuxt: { dependencies: ['nuxt'] },
          'postgres-drizzle': { dependencies: ['drizzle-orm'] },
          'gitlab-ci-patterns': { files: ['.gitlab-ci.yml'] }
        }

        const stackKit: FixtureKit = {
          name: '@fixture/stack',
          version: '1.0.0',
          archive: {
            setup: {
              skills: Object.entries(fits).map(([name, appliesTo]) => ({
                name,
                policy: 'recommended' as const,
                source: { kind: 'local_path' as const, path: `skills/${name}` },
                appliesTo
              }))
            },
            files: Object.fromEntries(
              Object.keys(fits).map(name => [`skills/${name}/SKILL.md`, { utf8: `# ${name}\n` }])
            )
          }
        }

        const core = fakeCore()
        const briefs: string[] = []
        const preflights: Record<string, string>[] = []

        yield* execute(
          core,
          withLaunch(
            {
              brief: kitBrief('claude', [stackKit], { listedSkills: [] }),
              setupArchive: () => encodeSetupArchive(stackKit.archive).pipe(Effect.orDie),
              preflight: mcp => Effect.sync(() => void preflights.push({ ...mcp.env }))
            },
            { workspace: { path: checkout } }
          ),
          undefined,
          {
            ...fs,
            writeFileString: (path, content) =>
              Effect.andThen(
                Effect.sync(() => (path.endsWith('/kitman-brief.md') ? void briefs.push(content) : undefined)),
                fs.writeFileString(path, content)
              )
          }
        )

        expect(briefs[0]).toMatch(
          /\n\nThis repository fits: effect-ts, postgres-drizzle, gitlab-ci-patterns\. Load with skills\.$/u
        )
        expect(preflights[0]?.KITMAN_STEP_FITTING_SKILLS).toBe('effect-ts,postgres-drizzle,gitlab-ci-patterns')
        expect(harnessArgs(core)).not.toContain('--add-dir')

        yield* execute(
          fakeCore(),
          withLaunch(
            {
              brief: kitBrief('claude', [stackKit], { listedSkills: [] }),
              setupArchive: () => encodeSetupArchive(stackKit.archive).pipe(Effect.orDie),
              preflight: mcp => Effect.sync(() => void preflights.push({ ...mcp.env }))
            },
            { workspace: { path: checkout, pathPrefix: 'packages/api' } }
          )
        )

        expect(preflights[1]?.KITMAN_STEP_FITTING_SKILLS).toBe('effect-ts,postgres-drizzle')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('points a sandboxed OpenCode at its config directory, and leaves one on the host in its home', () =>
    Effect.gen(function* () {
      const home = yield* testHome
      const onHost = fakeCore()

      yield* runInHome(home, kitLaunch('opencode', []), onHost)
      expect(terminalEnv(onHost)).not.toHaveProperty('XDG_DATA_HOME')

      const core = fakeCore({ holdsTurn: true })

      const attempt = yield* Effect.forkChild(
        execute(core, { ...kitLaunch('opencode', []), sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } })
      )

      yield* core.answered('terminal.send')
      expect(terminalEnv(core)?.XDG_DATA_HOME).toMatch(/kitman-harness-.*\/data$/u)

      yield* core.report('t1', 'done')
      yield* Fiber.join(attempt)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('has a sandboxed OpenCode look for its config where the Runner made the directory', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const operatorConfig = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-test-xdg-config-' })

      const configHomeOf = (env: Record<string, string>) =>
        Effect.gen(function* () {
          const core = fakeCore({ holdsTurn: true })

          const attempt = yield* Effect.forkChild(
            execute(core, {
              ...kitLaunch('opencode', []),
              sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) }
            }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: '/usr/bin', ...env } }))))
          )

          yield* core.answered('terminal.send')
          const configHome = terminalEnv(core)?.XDG_CONFIG_HOME
          const kept = keptNames(core)

          yield* core.report('t1', 'done')
          yield* Fiber.join(attempt)

          expect(kept).toContain('XDG_CONFIG_HOME')

          if (!RuntimeType.isString(configHome)) throw new TestFailure({ message: 'XDG_CONFIG_HOME is not a string' })
          expect(yield* fs.exists(`${configHome}/opencode`)).toBe(true)

          return configHome
        })

      expect(yield* configHomeOf({ XDG_CONFIG_HOME: operatorConfig })).toBe(operatorConfig)
      expect(yield* configHomeOf({})).toBe(`${harnessHome}/.config`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("adds a Kit's remote MCP host to the Step's egress allowance", () =>
    Effect.gen(function* () {
      const core = fakeCore({ holdsTurn: true })
      const fs = yield* FileSystem.FileSystem
      const input = kitLaunch('claude', [teamKit])

      const attempt = yield* Effect.forkChild(
        execute(core, { ...input, sandbox: { backend: 'srt', policy: srtPolicy({ hosts: [] }) } })
      )

      yield* core.answered('terminal.send')

      const settings = argvOf(core)[2]

      expect(decodeJsonStringSync(yield* fs.readFileString(settings ?? ''))).toMatchObject({
        network: { allowedDomains: ['mcp.linear.app'] }
      })

      yield* core.report('t1', 'done')
      yield* Fiber.join(attempt)
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('the prompt a silent launch stopped at', () => {
  it.each([
    [
      'mise config files in ~/runs/a are not trusted. Trust them?\n\n  Yes   No   All\n\n←/→ toggle • y/n/a • enter submit\n',
      'mise config files in ~/runs/a are not trusted. Trust them? Yes   No   All ←/→ toggle • y/n/a • enter submit'
    ],
    ['Overwrite settings? [y/N]\n', 'Overwrite settings? [y/N]'],
    ['Updated 3 plugins.\n\nPress Enter to continue:\n', 'Press Enter to continue:'],
    ['Continue? y/n\n', 'Continue? y/n'],
    ['Choose a theme\n\n ❯ Dark\n   Light\n', 'Choose a theme ❯ Dark Light'],
    ['Choose a theme\n  Dark\n❯ Light\n', 'Choose a theme Dark ❯ Light'],
    ['? Which model\n❯ opus\n  sonnet\n', '? Which model ❯ opus sonnet'],
    [
      'Trust this folder\n 1. Yes\n 2. No\n\n↑/↓ navigate · enter select\n',
      'Trust this folder 1. Yes 2. No ↑/↓ navigate · enter select'
    ],
    [
      'Select login method:\n\n ❯ 1. Claude account with subscription\n   2. Anthropic Console account\n   3. Bedrock\n   4. Vertex\n',
      'Select login method: ❯ 1. Claude account with subscription 2. Anthropic Console account 3. Bedrock 4. Vertex'
    ]
  ])('is read from %j', (screen, prompt) => {
    expect(promptAsked(screen)).toBe(prompt)
  })

  it.each([
    '',
    'Loading plugins…\n',
    'Is HTTPS_PROXY reachable? It refused the connection.\nRetrying in 180 seconds…\n',
    'Do you trust the files in this folder?\nChecking the folder, which takes a while for a large repository.\n',
    'Is HTTPS_PROXY reachable?\n- retrying in 180 seconds\n',
    'Is HTTPS_PROXY reachable?\nRetrying in 180 s (Ctrl+C to cancel)\n',
    'Is HTTPS_PROXY reachable?\nwaiting to retry\n',
    'Is HTTPS_PROXY reachable?\n✔ proxy checked\n• retrying shortly\n',
    'Proxy diagnostics\n1. DNS resolved.\n2. Connection refused.\n',
    '$ npm run dev\n> app@1.0.0 dev\n> vite\n',
    'Starting server\n> build\n> test\n',
    'Steps\n1. Fetch\n2. Build\n',
    'Log\n● node 22\n● python 3.12\n',
    'Tasks\n[x] build\n[ ] test\n',
    'Downloading node 22\n● fetching\n● extracting\n',
    'Trust this folder\n 1. Yes\n 2. No\n',
    'Starting server\n> vite\nwaiting\n'
  ])('is none on %j, which waits for no answer', screen => {
    expect(promptAsked(screen)).toBeUndefined()
  })
})

describe('the wrapper that trusts the workspace’s mise config', () => {
  /**
   * What the wrapped command sees of MISE_TRUSTED_CONFIG_PATHS, with `setting` as what mise trusts where it runs.
   * mise is on PATH, or only reached through `shim`, the Harness's mise shim, as `mise activate --shims` sets it up.
   * It runs in a checkout whose config mise does not trust yet, where mise and its shims, sed and readlink among
   * them where mise installs coreutils, fail.
   */
  const trustedWith = (
    setting: string | undefined,
    environment: Record<string, string> = {},
    reach: 'path' | 'shim' = 'path'
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-mise-trust-' })
      const installed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-mise-install-' })
      const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-mise-checkout-' })

      const tools = yield* spawner.string(
        ChildProcess.make('sh', ['-c', 'command -v sed && command -v readlink'], { env: { PATH: '/usr/bin:/bin' } })
      )

      const [sed = '', readlink = ''] = tools.trim().split('\n')
      const untrusted = '[ "$(pwd)" = / ] || { echo "mise ERROR Config files are not trusted." >&2; exit 1; }'

      for (const [name, real] of [
        ['sed', sed],
        ['readlink', readlink]
      ]) {
        yield* fs.writeFileString(`${bin}/${name}`, `#!/bin/sh\n${untrusted}\nexec '${real}' "$@"\n`)
        yield* fs.chmod(`${bin}/${name}`, 0o755)
      }

      if (setting !== undefined) {
        yield* fs.writeFileString(
          `${installed}/mise`,
          `#!/bin/sh\nif [ "$1" = settings ]; then ${untrusted}; printf '%s\\n' '${setting}'; else printf %s "\${MISE_TRUSTED_CONFIG_PATHS-unset}"; fi\n`
        )
        yield* fs.chmod(`${installed}/mise`, 0o755)
        yield* fs.symlink(`${installed}/mise`, reach === 'path' ? `${bin}/mise` : `${bin}/claude`)
      }

      const harness =
        reach === 'shim' ? ['claude'] : ['/bin/sh', '-c', 'printf %s "${MISE_TRUSTED_CONFIG_PATHS-unset}"']

      const [shell = 'sh', ...argv] = withMiseTrust('/runner/runs/a', harness)

      return yield* spawner.string(
        ChildProcess.make(`/bin/${shell}`, argv, { cwd: checkout, env: { PATH: bin, ...environment } })
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

  it.effect('adds the workspace to the paths mise trusts, keeping a parent config trusted in config.toml', () =>
    Effect.gen(function* () {
      expect(yield* trustedWith('["~/code", "/srv/parent/mise.toml"]')).toBe(
        '~/code:/srv/parent/mise.toml:/runner/runs/a'
      )
    })
  )

  it.effect('trusts only the workspace when mise trusts nothing', () =>
    Effect.gen(function* () {
      expect(yield* trustedWith('[]')).toBe('/runner/runs/a')
    })
  )

  it.effect('leaves the trusted paths as they are when one has a colon, which the variable cannot hold', () =>
    Effect.gen(function* () {
      expect(yield* trustedWith('["/srv/a:b"]', { MISE_TRUSTED_CONFIG_PATHS: '/kept' })).toBe('/kept')
    })
  )

  it.effect('reads the paths mise trusts through the Harness’s mise shim when mise is not on PATH', () =>
    Effect.gen(function* () {
      expect(yield* trustedWith('["~/code"]', {}, 'shim')).toBe('~/code:/runner/runs/a')
    })
  )

  it.effect('adds the workspace to the trusted paths it inherits where it cannot reach mise', () =>
    Effect.gen(function* () {
      expect(yield* trustedWith(undefined, { MISE_TRUSTED_CONFIG_PATHS: '/kept' })).toBe('/kept:/runner/runs/a')
      expect(yield* trustedWith(undefined)).toBe('/runner/runs/a')
    })
  )
})

describe('an agent whose Runner restarted', () => {
  it.each([
    { name: 'works on its first turn', state: 'live', status: { state: 'working' }, turn: 0, is: true },
    { name: 'waits after a turn', state: 'live', status: { state: 'idle' }, turn: 1, is: true },
    { name: 'was not given its brief yet', state: 'live', status: { state: 'idle' }, turn: 0, is: false },
    { name: 'has not said anything yet', state: 'live', status: null, turn: 0, is: false },
    { name: 'has ended', state: 'exited', status: { state: 'idle' }, turn: 1, is: false }
  ] as const)('is at work in its terminal: $is, when it $name', ({ is, ...terminal }) => {
    expect(isAtWork(terminal)).toBe(is)
  })
})

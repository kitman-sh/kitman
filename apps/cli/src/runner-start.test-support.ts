import type { StepScopes } from '@kitman/agent-runtime'
import { HerdrCore, type HerdrCoreValue } from '@kitman/agent-runtime/herdr-core-connection'
import type { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { makeRealWork } from '@kitman/agent-runtime/real-work.test-support'
import type { AgentStepWorkUnit, Runner, RunnerPriority, RunnerSettings, VerificationWorkUnit } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import type { RunnerRpcError } from '@kitman/live/rpc/runner'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import { ChildProcess } from 'effect/process'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { storeAgentCredential } from './auth'
import { OpenRunnerRpc, runEffect, type RunnerMachineValue, SandboxHostProbe } from './commands'
import { CliError } from './errors'
import { generateAgentKeyPair } from './mcp-auth'
import { OpenHerdrCore } from './runner-startup'
import { failureMessage, fakeFetch, plainMachine, withFetch, writeText } from './test-support'

export const apiUrl = 'https://api.kitman.test'

export const at = '2026-10-25T00:00:00.000Z'

export const personalRunner = {
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'agent-1',
  credentialHostId: 'host-1',
  ownership: { kind: 'personal', ownerUserId: 'user-1' },
  teamGrantIds: [],
  name: 'laptop',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  labels: ['kitman-runner', 'kitman-loop', 'herdr'],
  createdAt: at,
  updatedAt: at
}

export const defaultSettings: Omit<RunnerSettings, 'failedWorkspaceRetentionHours'> = {
  ioConcurrency: 1,
  computeConcurrency: 1,
  priority: 'normal',
  sandbox: 'srt',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  memoryGib: 'auto',
  cpuCores: 'auto',
  previousHarnesses: [],
  environmentDiskGib: 'auto'
}

/** Kitman answering the Runner's heartbeat with these settings. */
export const withSettings =
  (settings: (nth: number) => Partial<typeof defaultSettings>, runner: Partial<Pick<Runner, 'ownership'>> = {}) =>
  (route: string, nth: number) =>
    route === 'POST /v1/runners/runner-1/heartbeat'
      ? Response.json({ ...personalRunner, ...runner, settings: { ...defaultSettings, ...settings(nth) } })
      : undefined

export const replica = { id: 'replica-1', runnerId: 'runner-1', workspaceId: 'ws-1', status: 'active', name: 'replica' }

export type Call = { readonly route: string; readonly authorization: string | null; readonly body?: unknown }

/** Kitman as runner-1's Runner sees it; `answer` replaces the answer to the `nth` call of a route. */
export const fakeKitman = (answer: (route: string, nth: number) => Response | undefined = () => undefined) => {
  const calls: Call[] = []

  const respond = (index: number, route: string, authorization: string | null, text: string) => {
    // The token endpoint takes a form.
    if (text.startsWith('{')) calls[index] = { route, authorization, body: decodeJsonStringSync(text) }

    const answered = answer(route, calls.slice(0, index + 1).filter(call => call.route === route).length)

    if (answered !== undefined) return answered

    if (route === 'POST /v1/runners/runner-1/heartbeat') return Response.json(personalRunner)

    if (route.startsWith('POST /v1/runners/runner-1/replicas')) return Response.json(replica)

    return new Response(`no route for ${route}`, { status: 404 })
  }

  const fetch = fakeFetch((url, init) => {
    const request = new Request(url, init)
    const route = `${request.method} ${new URL(request.url).pathname}`

    // Recorded when sent: a request the CLI abandons can finish reading its body after a later one.
    const authorization = request.headers.get('authorization')
    const index = calls.push({ route, authorization }) - 1

    return request.text().then(text => respond(index, route, authorization, text))
  })

  return { calls, fetch }
}

export const storeRunnerCredentialAt = Effect.fnUntraced(function* (kitman: string) {
  const keyPair = yield* generateAgentKeyPair

  yield* storeAgentCredential(kitman, 'herdr-runner:runner-1', {
    agentId: 'agent-1',
    hostId: 'host-1',
    privateKeyJwk: keyPair.privateKeyJwk,
    publicKeyJwk: keyPair.publicKeyJwk
  })
})

export const storeRunnerCredential = storeRunnerCredentialAt(apiUrl)

type HostProbe = (command: string, args: readonly string[]) => Effect.Effect<boolean>

/** A host with what srt needs and no docker daemon. */
export const srtHost: HostProbe = command => Effect.succeed(command !== 'docker')

const unexpected = (call: string) => () => Effect.die(`the Runner made an unexpected ${call} call`)

/** A Runner RPC that has no work. */
export const idleRunnerRpc: RunnerRpcClient = {
  claim: () => Effect.never,
  heartbeat: () => Effect.succeed({ settled: false }),
  complete: () => Effect.void,
  release: () => Effect.void,
  claimEmbedding: () => Effect.succeed({}),
  completeEmbedding: () => Effect.succeed({ settled: false }),
  knownEvidence: unexpected('knownEvidence'),
  resolveChecks: unexpected('resolveChecks'),
  approvedSurface: unexpected('approvedSurface'),
  checkBaseline: unexpected('checkBaseline'),
  approveBaseline: unexpected('approveBaseline'),
  surfacePrepareSecrets: unexpected('surfacePrepareSecrets'),
  holdConstraints: unexpected('holdConstraints'),
  networkHosts: unexpected('networkHosts'),
  createRunFile: unexpected('createRunFile'),
  runFileParts: unexpected('runFileParts'),
  completeRunFile: unexpected('completeRunFile'),
  bundle: unexpected('bundle'),
  settledRuns: () => Effect.succeed([]),
  settledRunStates: () => Effect.succeed([]),
  workUnitHolds: () => Effect.succeed([]),
  reportSteer: () => Effect.void,
  reportSizes: () => Effect.void,
  expectedSize: unexpected('expectedSize'),
  reportEnvironments: () => Effect.void,
  reportUnclaimedEnvironment: () => Effect.void,
  appendTranscript: () => Effect.void,
  createCheckpointFile: unexpected('createCheckpointFile'),
  checkpointFileParts: unexpected('checkpointFileParts'),
  completeCheckpointFile: unexpected('completeCheckpointFile'),
  saveCheckpoint: () => Effect.void,
  askAboutRefusedPush: unexpected('askAboutRefusedPush'),
  holdRefusedPush: unexpected('holdRefusedPush'),
  resumeCheckpoint: () => Effect.undefined,
  settledCheckpoints: Effect.succeed([]),
  forgetCheckpoints: () => Effect.void,
  commandRepositories: unexpected('commandRepositories'),
  registryPushAccess: unexpected('registryPushAccess'),
  forgeAccess: () => Effect.undefined,
  repositoryFetchAccess: () => Effect.undefined,
  checkpointCleanupAccess: () => Effect.undefined,
  listen: () => Effect.never
}

/**
 * `herdr`, which logs each call to `herdr.log`, a `kitman` whose MCP server hands out the brief, and a `docker` with no
 * daemon: `settle` waits for each command, so a slow daemon would hold a test until its time limit.
 */
export const stubCommands = (home: string) =>
  Effect.gen(function* () {
    yield* (yield* FileSystem.FileSystem).makeDirectory(`${home}/bin`)
    yield* writeText(`${home}/bin/herdr`, `#!/bin/sh\necho "herdr $*" >> "${home}/herdr.log"\n`, { mode: 0o755 })
    yield* writeText(`${home}/bin/docker`, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    yield* writeText(
      `${home}/bin/kitman`,
      `#!/bin/sh\nprintf '%s\\n' '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"brief"}]}}'\n`,
      { mode: 0o755 }
    )

    yield* Effect.acquireRelease(
      Effect.sync(() => prependToPath(`${home}/bin`)),
      previous => Effect.sync(() => setPath(previous))
    )
  })

export function prependToPath(directory: string) {
  // oxlint-disable-next-line effecttsgo/process-env -- the Runner's children find commands on this process's PATH
  const previous = process.env.PATH ?? ''
  setPath(`${directory}:${previous}`)

  return previous
}

export function setPath(path: string) {
  // oxlint-disable-next-line effecttsgo/process-env -- as above
  process.env.PATH = path
}

const ReplicaHeartbeatBody = Schema.Struct({ capacity: Schema.Struct({ ioConcurrency: Schema.Finite }) })

/** The capacity each replica heartbeat in `calls` reported. */
export const replicaCapacities = (calls: readonly Call[]) =>
  calls
    .filter(call => call.route === 'POST /v1/runners/runner-1/replicas/replica-1/heartbeat')
    .flatMap(call =>
      Option.match(Schema.decodeUnknownOption(ReplicaHeartbeatBody)(call.body), {
        onNone: () => [],
        onSome: body => [body.capacity.ioConcurrency]
      })
    )

const noScopedProcesses: StepScopes = {
  contain: (_runnerId, _attemptId, argv) => Effect.succeed(argv),
  processes: () => Effect.succeed([])
}

/** A machine with a systemd user manager, whose Runner slice takes each Priority, recorded in `priorities`. */
export const scopedMachine = (priorities: RunnerPriority[] = []): RunnerMachineValue => ({
  ...plainMachine,
  scopes: noScopedProcesses,
  applyPriority: (_runnerId, priority) => Effect.sync(() => (priorities.push(priority), { priority }))
})

/** Per-file work tracker and Runner start helpers for split `runner-start.*.test.ts` suites. */
export const createRunnerStartWork = () => {
  /** What the CLI has running, but for the one command a test here has hang until the clock stops it. */
  const work = makeRealWork(
    command =>
      ChildProcess.isStandardCommand(command) && command.command === 'herdr-core' && command.args[0] === 'update'
  )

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

  return { work, start, settle, runAdvancing }
}

export type FakeCore = ReturnType<typeof makeFakeHerdrCore>

/** Runs `effect` with `core` as herdr-core, recording the session each opening names. */
export const onCore = (core: HerdrCoreValue | FakeCore, sessions: (string | undefined)[] = []) =>
  Effect.provideService(OpenHerdrCore, (options: { readonly session?: string }) => {
    sessions.push(options.session)

    return 'layer' in core ? Effect.provide(Effect.service(HerdrCore), core.layer) : Effect.succeed(core)
  })

const sharedRunner = { ...personalRunner, ownership: { kind: 'team', teamId: 'team-1' } }

export const asShared = (route: string) =>
  route === 'POST /v1/runners/runner-1/heartbeat' ? Response.json(sharedRunner) : undefined

export const prompt = 'Draft the plan'

export const agentStep: AgentStepWorkUnit = {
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
export const verification = (id: string, capacitySlot: string): VerificationWorkUnit => ({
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

/**
 * A Runner RPC that hands out `work` on the first claim and `noWork` after, or refuses every claim with `claimRefusal`. Its heartbeat reports the Output submitted
 * once `outputSubmitted` says so; `claimed` resolves at the first claim and `completed` with the first completion. Its
 * `listen` hands out the replica's signals.
 */
export const fakeRunnerRpc = (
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

const ReportedProblems = Schema.Struct({ problems: Schema.Array(Schema.Unknown) })

/** The Problems each heartbeat that carried them reported. */
export const heartbeatProblems = (calls: readonly Call[]) =>
  calls.flatMap(({ route, body }) =>
    route === 'POST /v1/runners/runner-1/heartbeat' && Schema.is(ReportedProblems)(body) ? [body.problems] : []
  )

export const idleHost = () => ({
  memory: {
    totalBytes: 64 * 1024 * 1024 * 1024,
    availableBytes: 40 * 1024 * 1024 * 1024,
    swapTotalBytes: 0,
    swapFreeBytes: 0
  },
  cpuPsi: { avg10: 0, avg60: 0, avg300: 0 }
})

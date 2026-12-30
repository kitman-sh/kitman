import { AgentBackend } from '@kitman/agent-runtime/agent-backend'
import {
  agentStepExecutor,
  type StepCheckpoints,
  type StepCheckpointValue
} from '@kitman/agent-runtime/agent-step-executor'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { runCommand } from '@kitman/agent-runtime/command'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { signedFor, testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { connectedTo, machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { environmentBundle } from '@kitman/agent-runtime/environment/environment-trust'
import type { StepEnvironments } from '@kitman/agent-runtime/environment/step-environment'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import type { StepSteering } from '@kitman/agent-runtime/agent-step-attempt'
import { parkedStep } from '@kitman/agent-runtime/environment/parked-step'
import { herdrCoreAgentBackendLayer } from '@kitman/agent-runtime/herdr-core-agent-backend'
import { herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { agentStepSandboxPolicy, runnerStepAttemptFromAgentStep } from '@kitman/agent-runtime/herdr-executor'
import { kitmanMcpPreflight } from '@kitman/agent-runtime/kitman-mcp-preflight'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import {
  type ClaudeLogin,
  keepClaudeLogin,
  runnerClaudeLogin,
  runnerLoginFile
} from '@kitman/agent-runtime/runner-logins'
import { stepProcessesLayer } from '@kitman/agent-runtime/step-processes'
import type { AgentStepWorkUnit, TranscriptAppendEntry } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { mintStepCredential } from '@kitman/core/step-brief'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { ChildProcessSpawner } from 'effect/process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Kitman is a real HTTP server, and a TLS one for Environments
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { createServer as createSecureServer } from 'node:https'
import { agentStepRan } from './commands'
import { EngineFilesUnderTest, kitmanImage, Machines } from './environments.test-support'
import { connectorHost, type FakeClaudeAccount, servedSecurely } from './fake-claude-account.test-support'
import { type ClaudeCall, fakeClaudeModel } from './fake-claude-model.test-support'
import { runnerHarnesses } from './runner-harnesses.test-support'
import { freePort } from './user-unit'

export type AgentSandbox = 'srt' | 'vm'

/** What the agent of a Step that carries on is told: in its Environment, and in another from its last checkpoint. */
const carriesOn = [
  'Kitman paused this Step while it waited for an answer from a person.',
  'Kitman moved this Step to another machine after the last one stopped.'
]

/** The checkpoints of one Step, as Kitman keeps them for whichever Runner has it. */
export const keptCheckpoints = () => {
  const saved: StepCheckpointValue[] = []

  const checkpoints: StepCheckpoints = {
    resume: () => Effect.sync(() => saved.at(-1)),
    save: (_work, checkpoint) => Effect.sync(() => void saved.push(checkpoint)),
    sessionUpdated: () => Effect.never
  }

  return { checkpoints, last: () => saved.at(-1) }
}

/** Kitman's API for one StepAttempt, which takes only its `credential`. Nobody answers its Questions. */
export const fakeStepKitman = (credential: string) => {
  const outputs: string[] = []
  let isAsked = false

  const answer = (request: IncomingMessage, response: ServerResponse) => {
    const said = (status: number, body: Readonly<Record<string, string>>) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(encodeUnknownJsonStringSync(body))

    if (request.headers['x-kitman-step-credential'] !== credential) return said(401, {})

    if (request.url?.endsWith('/brief') === true) return said(200, { prompt: 'Do the work.' })

    if (request.url?.includes('/questions') === true) {
      isAsked = true

      return said(200, { id: 'question-1', status: 'open' })
    }

    if (request.url?.endsWith('/output') !== true) return said(404, {})
    let body = ''
    request.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')))

    return request.on('end', () => {
      outputs.push(body)
      said(200, { status: 'accepted' })
    })
  }

  return { outputs, isAsked: () => isAsked, answer }
}

/** Anthropic's hosts, each at an address of its own on this machine, by which Egress finds its server. */
const claudeHosts: Readonly<Record<string, string>> = {
  'api.anthropic.com': '127.0.0.11',
  'platform.claude.com': '127.0.0.12',
  [connectorHost]: '127.0.0.13'
}

/** The name an Environment sees as the issuer of every host's own certificate, which Egress's own would not have. */
export const authorityOfHosts = 'Authority of the hosts'

/**
 * Runs agent Steps on this machine as a Runner of its own does, with Claude Code as its maker ships it and a model and
 * a Kitman that are fake. An Environment finds the two at `model.test` and `kitman.test`.
 */
export const agentStepsOn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const machines = yield* Machines
  const image = yield* kitmanImage
  const harnesses = yield* runnerHarnesses()
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kags-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const hostsAuthority = testAuthority(authorityOfHosts)
  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)
  const claudePorts = new Map<string, number>()

  yield* startEgress({
    files: egressFiles,
    port: yield* freePort(`egress-${runnerId}`),
    authorities: `${directory}/authority`,
    upstreamCA: hostsAuthority.certPem,
    lookup: host => {
      const claudes = claudeHosts[host]

      if (claudes !== undefined) return Effect.succeed([claudes])

      return ['model.test', 'kitman.test'].includes(host) ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
    },
    connect: (address, port) => {
      const claudes = claudePorts.get(address)

      return claudes === undefined ? connectedTo(address, port) : connectedTo('127.0.0.1', claudes)
    },
    // The servers listen on this machine's loopback, which Egress otherwise never reaches.
    addressGuard: { allowedDomains: ['127.0.0.1', ...Object.values(claudeHosts)] },
    report: () => Effect.void
  })

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)
  const environments = makeCheckEnvironments({ engine, runnerId, noteKey: 'note-key' })

  const environmentsFor = (overrides: Partial<StepEnvironments>): StepEnvironments => ({
    engine,
    files,
    environments,
    certificate: Effect.map(runnerAuthority(`${directory}/authority`), ({ certificate }) => certificate),
    harnesses,
    budget: Effect.succeed({ nanoCpus: 2e9, memoryBytes: 1024 ** 3 }),
    image,
    ...overrides
  })

  const session = `kitman-test-${runnerId}`

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const ownLogin = { dataDir: `${directory}/data`, runnerId }

  /** Puts `login` on the Runner as its owner does, and serves `account` at the hosts of Anthropic. */
  const signIn = Effect.fnUntraced(function* (account: FakeClaudeAccount, login: ClaudeLogin) {
    yield* keepClaudeLogin(ownLogin, login, Effect.void)

    yield* Effect.forEach(Object.entries(account.elsewhere), ([host, answer]) =>
      Effect.map(servedSecurely(answer, signedFor(hostsAuthority, host)), port =>
        claudePorts.set(claudeHosts[host] ?? '', port)
      )
    )
  })

  /** Has the Environment trust the hosts themselves too, as Egress decrypts nothing for them. */
  const trustHosts = (environment: string) =>
    engine
      .run(environment, {
        command: ['sh', '-c', `printf '%s\\n' "$1" >>${environmentBundle}`, 'sh', hostsAuthority.certPem]
      })
      .pipe(Effect.flatMap(readCommandOutput), Effect.provideService(Engine, engine), Effect.orDie, Effect.asVoid)

  const onOwnLogin: Partial<StepEnvironments> = {
    login: runnerClaudeLogin(ownLogin),
    engine: {
      ...engine,
      trust: (environment, certificate) =>
        Effect.andThen(engine.trust(environment, certificate), trustHosts(environment))
    }
  }

  /** Runs `work` with a model that has the agent make `calls`. */
  const run = Effect.fnUntraced(function* (
    work: AgentStepWorkUnit,
    {
      in: backend = 'vm',
      calls,
      before,
      beforePreflight,
      account,
      using = account === undefined ? {} : onOwnLogin,
      answersMerged = false,
      idleGraceMs = 60_000,
      helpers = {},
      steering,
      executionTimeoutMs,
      checkpoints,
      until = Effect.never
    }: {
      readonly in?: AgentSandbox
      readonly calls: readonly ClaudeCall[]
      /** Runs before the model makes the call of this number, with the Environment the Step is in. */
      readonly before?: (call: number, environment: string, stepCredential: string) => Effect.Effect<void>
      /** Runs before the Step tries `kitman` out in its Environment, ahead of its Harness. */
      readonly beforePreflight?: (environment: string) => Effect.Effect<void>
      readonly using?: Partial<StepEnvironments>
      /** Has the Step run on the owner's login of this account, which `signIn` put on the Runner. */
      readonly account?: FakeClaudeAccount
      /** Whether the Output says that the agent settled the merge. */
      readonly answersMerged?: boolean
      readonly idleGraceMs?: number
      /** The calls of each helper agent, by the prompt it is started with. */
      readonly helpers?: Readonly<Record<string, readonly ClaudeCall[]>>
      readonly steering?: StepSteering
      readonly executionTimeoutMs?: number
      /** Where the Step's checkpoints go, each second; it has none when left out. */
      readonly checkpoints?: StepCheckpoints
      /** Has the Runner cancel the Step once it ends. */
      readonly until?: Effect.Effect<void>
    }
  ) {
    const stepCredential = mintStepCredential('secret-of-the-test', {
      stepAttemptId: work.id,
      leaseId: work.lease.leaseId,
      fencingToken: work.lease.fencingToken
    })

    const kitman = fakeStepKitman(stepCredential)
    const inVm = backend === 'vm'
    // srt has programs reach 127.0.0.1 themselves, inside the sandbox, and any other address through its proxy.
    const address = inVm ? '127.0.0.1' : '127.0.0.2'

    const kitmanPort = yield* Effect.flatMap(
      listening(
        inVm
          ? createSecureServer(signedFor(hostsAuthority, 'kitman.test'), kitman.answer)
          : createServer(kitman.answer),
        address
      ),
      portOf
    )

    const running = Effect.map(engine.list({ runnerId, kind: 'agent' }), ([environment]) => environment?.id ?? '')

    const model = yield* fakeClaudeModel(calls, {
      address,
      since: carriesOn,
      helpers,
      ...(account === undefined ? undefined : { account, tls: signedFor(hostsAuthority, 'api.anthropic.com') }),
      before: call =>
        Effect.flatMap(Effect.orDie(running), environment => before?.(call, environment, stepCredential) ?? Effect.void)
    })

    if (account !== undefined) claudePorts.set(claudeHosts['api.anthropic.com'] ?? '', model.port)

    const modelHost = `${inVm ? 'model.test' : address}:${model.port}`
    const apiUrl = inVm ? `https://kitman.test:${kitmanPort}` : `http://${address}:${kitmanPort}`
    const workRoot = `${directory}/work`
    const home = `${directory}/home`
    yield* fs.makeDirectory(home, { recursive: true })
    // What the operator's own first start of Claude Code leaves, which `srt` carries.
    yield* fs.writeFileString(`${home}/.claude.json`, encodeUnknownJsonStringSync({ hasCompletedOnboarding: true }))

    const mounted = yield* harnesses(['claude'])
    const store = mounted.mounts[0]
    const onThisMachine = (program = '') => `${store?.source}${program.slice(store?.target.length)}`

    const given = {
      ...work,
      lease: { ...work.lease, leaseOwnerId: runnerId },
      stepCredential,
      ...(account === undefined ? { hosts: [...(work.hosts ?? []), modelHost] } : { wayIn: 'subscription' as const })
    }

    const policy = agentStepSandboxPolicy(
      given,
      apiUrl,
      {
        workRoot,
        bundleCache: `${directory}/bundles`,
        kitmanConfigDir: `${directory}/config`,
        authStore: `${directory}/config/auth.json`
      },
      backend
    )

    const entries: TranscriptAppendEntry[] = []
    const settled = Effect.sync(() => kitman.outputs.length > 0)
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const backendLayer = herdrCoreAgentBackendLayer({
      home,
      sandboxBackends: ['srt', 'vm'],
      srtBinaries: { claude: onThisMachine(mounted.harnesses.claude?.program) },
      environments: environmentsFor(using),
      outputPollMs: 500,
      idleGraceMs
    }).pipe(
      Layer.provide(herdrCoreLayer({ session })),
      Layer.provide(stepProcessesLayer),
      Layer.provide(BunServices.layer)
    )

    const kept = environmentsFor(using)

    const outcome = yield* AgentBackend.use(({ execute }) =>
      agentStepExecutor({
        rootDir: workRoot,
        home,
        sandbox: backend,
        parkedStep: (attemptId, wayIn) => parkedStep(kept, attemptId, wayIn),
        parkCheckEvery: '1 second',
        ...(checkpoints === undefined ? undefined : { checkpoints, checkpointEvery: '1 second' }),
        heartbeat: () =>
          Effect.map(settled, outputSubmitted => ({
            settled: false,
            outputSubmitted,
            questionOpen: kitman.isAsked(),
            ...(outputSubmitted && answersMerged ? { outputMerged: true } : undefined)
          })),
        transcripts: (_work, appended) => Effect.sync(() => void entries.push(...appended)),
        runAgent: (step, worktree, stepSession, steered, _refused, launched) =>
          execute({
            runnerId: step.lease.leaseOwnerId,
            sharedRunner: false,
            attempt: runnerStepAttemptFromAgentStep(step),
            workspace: {
              path: worktree,
              ...(step.repoBinding === undefined ? undefined : { repoBindingId: step.repoBinding.id })
            },
            launch: {
              brief: step.brief,
              stepCredential: step.stepCredential,
              apiUrl,
              kitmanMcp: { command: onThisMachine(mounted.kitman), args: ['mcp', 'run'] },
              preflight: mcp =>
                Effect.flatMap(
                  Effect.orDie(running),
                  environment => beforePreflight?.(environment) ?? Effect.void
                ).pipe(
                  Effect.andThen(kitmanMcpPreflight(mcp, { cache: false })),
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
                ),
              session: stepSession,
              ...(step.wayIn === undefined ? undefined : { wayIn: step.wayIn })
            },
            launched,
            ...(executionTimeoutMs === undefined ? undefined : { executionTimeoutMs }),
            ...(steering === undefined
              ? undefined
              : {
                  steering: {
                    ...steering,
                    report: (note, delivered) =>
                      Effect.andThen(delivered ? steered(note) : Effect.void, steering.report(note, delivered))
                  }
                }),
            checkHosts: [],
            sandbox: {
              backend,
              policy: {
                ...policy,
                environment: {
                  ...policy.environment,
                  ...(account === undefined
                    ? { ANTHROPIC_BASE_URL: `http://${modelHost}`, ANTHROPIC_AUTH_TOKEN: 'fake-model-token' }
                    : undefined)
                }
              }
            },
            settled
          }).pipe(Effect.flatMap(ran => agentStepRan(ran, { sandbox: backend, lacksLoginSecret: false })))
      })(given)
    ).pipe(
      Effect.raceFirst(until),
      Effect.provide(Layer.merge(backendLayer, Compression.layer)),
      Effect.scoped,
      Effect.exit
    )

    return {
      outcome,
      entries: entries.map(({ event }) => event),
      outputs: kitman.outputs,
      toolOutputs: model.outputs(),
      reportedTokens: model.reported(),
      offeredTools: model.offered(),
      hosts: policy.network === 'open' ? [] : policy.network.hosts,
      stepCredential
    }
  })

  return {
    run,
    signIn,
    /** The file of the login `signIn` keeps. */
    loginFile: runnerLoginFile({ ...ownLogin, harness: 'claude' }),
    engine,
    environments,
    image,
    machines,
    runnerId,
    directory,
    files,
    egressFiles
  }
})

/** An agent Step in a checkout of the origin's `feature`, which pushes what it does to `worked`. */
export const agentWork = (
  repository: { readonly url: string; readonly feature: string },
  overrides: Partial<AgentStepWorkUnit> = {}
): AgentStepWorkUnit => {
  const id = `attempt-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  return {
    kind: 'agent_step',
    resourceClass: 'io',
    workspaceId: 'workspace-1',
    id,
    teamId: 'team-1',
    runId: 'run-1',
    stepKey: 'build',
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
    brief: { stepAttemptId: id, harness: 'claude', prompt: 'Do the work.', outputSchema: { type: 'object' } },
    stepCredential: 'minted for each run',
    checkout: 'write',
    repoBinding: {
      id: 'repo-1',
      provider: 'github',
      host: 'github.com',
      owner: 'kitman',
      name: 'demo',
      repositoryUrl: repository.url,
      defaultTargetBranch: 'main'
    },
    baseRevision: repository.feature,
    branch: 'worked',
    ...overrides
  }
}

/** Prints which of the files, variables and command lines of an Environment hold `text`, which this never does itself. */
export const holding = (text: string) => `export LC_ALL=C
part='${text.slice(0, 5)}''${text.slice(5)}'
grep -rlsF --exclude-dir=proc --exclude-dir=sys --devices=skip -e "$part" / | sed 's/^/file /'
grep -la -e '[${text.slice(0, 1)}]${text.slice(1)}' /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null |
  sed 's|/proc/[0-9]*/|process |' | sort -u`

export const runsInShell = (command: string): ClaudeCall => ({ tool: 'Bash', input: { command, description: 'Run' } })

/** Claude Code edits only a file it has read. */
export const edits = (file: string, from: string, to: string): readonly ClaudeCall[] => [
  { tool: 'Read', input: { file_path: file } },
  { tool: 'Edit', input: { file_path: file, old_string: from, new_string: to } }
]

export const asksPerson: ClaudeCall = {
  tool: 'mcp__kitman__ask',
  input: {
    prompt: 'Which one?',
    informationOnly: true,
    recommendationReason: 'Only the person knows which one they own.'
  }
}

export const submitsOutput: ClaudeCall = {
  tool: 'mcp__kitman__submit_output',
  input: { output: { done: true } }
}

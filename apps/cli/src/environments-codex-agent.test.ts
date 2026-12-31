import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { AgentBackend } from '@kitman/agent-runtime/agent-backend'
import { agentStepExecutor } from '@kitman/agent-runtime/agent-step-executor'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { runCommand } from '@kitman/agent-runtime/command'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { signedFor, testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { parkedStep } from '@kitman/agent-runtime/environment/parked-step'
import type { StepEnvironments } from '@kitman/agent-runtime/environment/step-environment'
import { CheckEnvironmentLost } from '@kitman/agent-runtime/environment-shell'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { herdrCoreAgentBackendLayer } from '@kitman/agent-runtime/herdr-core-agent-backend'
import { HerdrCore, herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { agentStepSandboxPolicy, runnerStepAttemptFromAgentStep } from '@kitman/agent-runtime/herdr-executor'
import { kitmanMcpPreflight } from '@kitman/agent-runtime/kitman-mcp-preflight'
import { runnerAuthority, runnerAuthorityDirectory } from '@kitman/agent-runtime/runner-authority'
import { stepProcessesLayer } from '@kitman/agent-runtime/step-processes'
import { Compression } from '@kitman/core/compression'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { mintStepCredential } from '@kitman/core/step-brief'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { ChildProcessSpawner } from 'effect/process'
import * as Schedule from 'effect/Schedule'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Kitman is a real TLS server for Environments
import { createServer } from 'node:https'
import { agentWork, fakeStepKitman, holding, keptCheckpoints } from './agent-steps.test-support'
import { agentStepRan, herdrRunnerRootDir, OpenRunnerRpc, runEffect, SandboxHostProbe } from './commands'
import { downloads } from './engine-downloads.test-support'
import {
  dockerObstacle,
  EngineFilesUnderTest,
  kitmanImage,
  Machines,
  realEngineTests
} from './environments.test-support'
import { type CodexCall, fakeCodexModel } from './fake-codex-model.test-support'
import { compiledKitman, keptDownloads } from './harnesses.test-support'
import { codexModelHost, loopbackAddress, onHttpsPort } from './model-host.test-support'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { runnerHarnesses } from './runner-harnesses.test-support'
import { fakeKitman, idleRunnerRpc, srtHost, storeRunnerCredentialAt, withSettings } from './runner-start.test-support'
import { OpenHerdrCore } from './runner-startup'
import { cliTest, withFetch } from './test-support'
import { freePort } from './user-unit'

const noFiles = Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 }))

const runnerId = 'runner-1'

const key = 'sk-proj-planted-codex-key-of-the-runner-7a9c'

const codexShell = (cmd: string): CodexCall => ({ tool: 'exec_command', input: { cmd } })

const codexSubmitOutput: CodexCall = {
  namespace: 'mcp__kitman',
  tool: 'submit_output',
  input: { output: { done: true } }
}

const carriesOn = [
  'Kitman paused this Step while it waited for an answer from a person.',
  'Kitman moved this Step to another machine after the last one stopped.'
]

/**
 * Has `kitman runner start`, set to `vm` and with `OPENAI_API_KEY` alone, claim one Codex Step from a fake Kitman and
 * run it to completion against a fake Responses API server at `api.openai.com`.
 */
const claimedCodexStep = Effect.fnUntraced(function* (
  calls: readonly CodexCall[],
  before: (call: number, environment: string) => Effect.Effect<void> = () => Effect.void
) {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  yield* kitmanImage
  yield* compiledKitman(files)
  const kept = yield* keptDownloads(`${yield* downloads}/harnesses`)
  const origin = yield* checkedOrigin({ main: {}, feature: {} })
  const authority = testAuthority('Authority of the hosts')
  const session = `kitman-test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const work = agentWork(origin, {
    runId: `run-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`,
    brief: {
      stepAttemptId: 'ignored',
      harness: 'codex',
      model: 'gpt-5',
      prompt: 'Do the work.',
      outputSchema: { type: 'object' }
    }
  })

  const codexWork = { ...work, brief: { ...work.brief, stepAttemptId: work.id } }

  const stepCredential = mintStepCredential('secret-of-the-test', {
    stepAttemptId: codexWork.id,
    leaseId: codexWork.lease.leaseId,
    fencingToken: codexWork.lease.fencingToken
  })

  const stepKitman = fakeStepKitman(() => stepCredential)

  const kitmanPort = yield* Effect.flatMap(
    listening(createServer(signedFor(authority, 'kitman.test'), stepKitman.answer)),
    portOf
  )

  let authorizations: readonly (string | undefined)[] = []
  let websocketUpgrades: readonly string[] = []

  const { completion, kitman, ranIn } = yield* cliTest(
    () =>
      Effect.gen(function* () {
        const dataDir = yield* herdrRunnerRootDir
        const own = engineFiles(dataDir, runnerId)
        yield* fs.makeDirectory(own.directory, { recursive: true })

        for (const part of ['versions', 'state', 'images', 'snapshots', 'harnesses', 'programs', 'socket'] as const)
          yield* fs.symlink(files[part], own[part])

        const egressFiles = egressFilesIn(`${dataDir}/egress`)
        yield* fs.makeDirectory(egressFiles.directory, { recursive: true })
        const modelAddress = yield* loopbackAddress

        yield* startEgress({
          files: egressFiles,
          port: yield* freePort(`egress-${session}`),
          authorities: runnerAuthorityDirectory(dataDir, runnerId),
          upstreamCA: authority.certPem,
          lookup: host => {
            if (host === codexModelHost) return Effect.succeed([modelAddress])

            return host === 'kitman.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
          },
          addressGuard: { allowedDomains: ['127.0.0.1', modelAddress] },
          report: () => Effect.void
        })

        const engine = Context.get(
          yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))),
          Engine
        )

        const model = yield* fakeCodexModel(calls, {
          key,
          tls: signedFor(authority, codexModelHost),
          before: call =>
            engine.list({ runnerId, kind: 'agent', workUnitId: work.id }).pipe(
              Effect.orDie,
              Effect.flatMap(([environment]) => before(call, environment?.id ?? ''))
            )
        })

        yield* onHttpsPort(modelAddress, model.port)

        const apiUrl = `https://kitman.test:${kitmanPort}`
        const kitman = fakeKitman(withSettings(() => ({ sandbox: 'vm' })))
        yield* storeRunnerCredentialAt(apiUrl)

        const completed = yield* Deferred.make<Parameters<RunnerRpcClient['complete']>[0]>()
        const ranIn: unknown[] = []
        let isClaimed = false

        const runner = yield* Effect.forkChild(
          runEffect(['runner', 'start', runnerId, '--api-url', apiUrl]).pipe(
            withFetch(
              Object.assign(
                (input: RequestInfo | URL, init?: RequestInit) =>
                  (new Request(input, init).url.startsWith(apiUrl) ? kitman.fetch : kept)(input, init),
                { preconnect: () => {} }
              )
            ),
            Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
            Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
            Effect.provideService(SandboxHostProbe, Effect.succeed(srtHost)),
            Effect.provideService(OpenHerdrCore, () =>
              Effect.provide(Effect.service(HerdrCore), herdrCoreLayer({ session }))
            ),
            Effect.provideService(OpenRunnerRpc, () =>
              Effect.succeed({
                ...idleRunnerRpc,
                claim: ({ capacitySlot }) =>
                  Effect.suspend(() => {
                    if (isClaimed || !capacitySlot.startsWith('io')) return Effect.never
                    isClaimed = true

                    return Effect.succeed({
                      workUnit: {
                        ...codexWork,
                        stepCredential,
                        lease: { ...codexWork.lease, capacitySlot }
                      }
                    })
                  }),
                heartbeat: ({ harnessStarted, ranIn: backend }) =>
                  Effect.sync(() => {
                    if (harnessStarted === true) ranIn.push(backend)

                    return { settled: false, outputSubmitted: stepKitman.outputs.length > 0 }
                  }),
                holdConstraints: () => Effect.succeed({ added: [] }),
                createCheckpointFile: () => noFiles,
                createRunFile: () => noFiles,
                complete: completion => Effect.asVoid(Deferred.succeed(completed, completion))
              } satisfies RunnerRpcClient)
            )
          )
        )

        const checkEnvironments = makeCheckEnvironments({ engine, runnerId, noteKey: 'test' })

        const completion = yield* Effect.raceFirst(
          Deferred.await(completed),
          Effect.flatMap(Effect.exit(Fiber.join(runner)), ended => Effect.die(`the Runner ended: ${String(ended)}`))
        ).pipe(
          Effect.timeout('8 minutes'),
          Effect.ensuring(
            Fiber.interrupt(runner).pipe(
              Effect.andThen(
                checkEnvironments.sweep(
                  () => Effect.succeed([]),
                  () => Effect.succeed([work.runId])
                )
              ),
              Effect.ignore
            )
          )
        )

        authorizations = model.authorizations()
        websocketUpgrades = model.websocketUpgrades()

        return { completion, kitman, ranIn }
      }),
    { OPENAI_API_KEY: key, PATH: yield* Config.String('PATH') }
  )

  return { completion, kitman, ranIn, origin, outputs: stepKitman.outputs, authorizations, websocketUpgrades }
})

/** Runs Codex Steps on this machine in real VMs, with a fake Responses API server and fake Kitman. */
const codexStepsOn = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const image = yield* kitmanImage
  const harnesses = yield* runnerHarnesses()
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kcxs-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const hostsAuthority = testAuthority('Authority of the hosts')
  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)
  const modelAddress = yield* loopbackAddress

  yield* startEgress({
    files: egressFiles,
    port: yield* freePort(`egress-${runnerId}`),
    authorities: `${directory}/authority`,
    upstreamCA: hostsAuthority.certPem,
    lookup: host => {
      if (host === codexModelHost) return Effect.succeed([modelAddress])

      return host === 'kitman.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
    },
    addressGuard: { allowedDomains: ['127.0.0.1', modelAddress] },
    report: () => Effect.void
  })

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)
  const environments = makeCheckEnvironments({ engine, runnerId, noteKey: 'note-key' })

  const stepEnvironments: StepEnvironments = {
    engine,
    files,
    environments,
    certificate: Effect.map(runnerAuthority(`${directory}/authority`), ({ certificate }) => certificate),
    harnesses,
    budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * 1024 ** 3 }),
    image
  }

  const session = `kitman-test-${runnerId}`
  const runIds: string[] = []

  yield* Effect.addFinalizer(() =>
    Effect.ignore(
      environments.sweep(
        () => Effect.succeed([]),
        () => Effect.succeed(runIds)
      )
    )
  )

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const run = Effect.fnUntraced(function* (
    work: ReturnType<typeof agentWork>,
    {
      calls,
      before,
      checkpoints
    }: {
      readonly calls: readonly CodexCall[]
      readonly before?: (call: number, environment: string) => Effect.Effect<void>
      readonly checkpoints?: ReturnType<typeof keptCheckpoints>['checkpoints']
    }
  ) {
    if (!runIds.includes(work.runId)) runIds.push(work.runId)

    const stepCredential = mintStepCredential('secret-of-the-test', {
      stepAttemptId: work.id,
      leaseId: work.lease.leaseId,
      fencingToken: work.lease.fencingToken
    })

    const kitman = fakeStepKitman(() => stepCredential)

    const kitmanPort = yield* Effect.flatMap(
      listening(createServer(signedFor(hostsAuthority, 'kitman.test'), kitman.answer)),
      portOf
    )

    const running = Effect.map(engine.list({ runnerId, kind: 'agent' }), ([environment]) => environment?.id ?? '')

    const model = yield* fakeCodexModel(calls, {
      key,
      since: carriesOn,
      tls: signedFor(hostsAuthority, codexModelHost),
      before: call => Effect.flatMap(Effect.orDie(running), environment => before?.(call, environment) ?? Effect.void)
    })

    yield* onHttpsPort(modelAddress, model.port)

    const apiUrl = `https://kitman.test:${kitmanPort}`
    const workRoot = `${directory}/work`
    const home = `${directory}/home`
    yield* fs.makeDirectory(home, { recursive: true })
    const mounted = yield* harnesses(['codex'])
    const store = mounted.mounts[0]
    const onThisMachine = (program = '') => `${store?.source}${program.slice(store?.target.length)}`

    const given = {
      ...work,
      lease: { ...work.lease, leaseOwnerId: runnerId },
      stepCredential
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
      'vm'
    )

    const entries: { readonly kind: string; readonly state?: string }[] = []
    const settled = Effect.sync(() => kitman.outputs.length > 0)
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const backendLayer = herdrCoreAgentBackendLayer({
      home,
      sandboxBackends: ['vm'],
      environments: stepEnvironments,
      outputPollMs: 500,
      idleGraceMs: 60_000
    }).pipe(
      Layer.provide(herdrCoreLayer({ session })),
      Layer.provide(stepProcessesLayer),
      Layer.provide(BunServices.layer)
    )

    const outcome = yield* AgentBackend.use(({ execute }) =>
      agentStepExecutor({
        rootDir: workRoot,
        home,
        sandbox: 'vm',
        parkedStep: attemptId => parkedStep(stepEnvironments, attemptId),
        parkCheckEvery: '1 second',
        ...(checkpoints === undefined ? undefined : { checkpoints, checkpointEvery: '1 second' }),
        heartbeat: () => Effect.map(settled, outputSubmitted => ({ settled: false, outputSubmitted })),
        transcripts: (_work, appended) => Effect.sync(() => void entries.push(...appended.map(({ event }) => event))),
        runAgent: (step, worktree, stepSession, _steered, _refused, launched) =>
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
              ...(step.policies === undefined ? undefined : { policies: step.policies }),
              apiUrl,
              kitmanMcp: { command: onThisMachine(mounted.kitman), args: ['mcp', 'run'] },
              preflight: mcp =>
                kitmanMcpPreflight(mcp, { cache: false }).pipe(
                  Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
                ),
              session: stepSession
            },
            launched,
            checkHosts: [],
            sandbox: { backend: 'vm', policy },
            settled
          }).pipe(Effect.flatMap(ran => agentStepRan(ran, { sandbox: 'vm', lacksLoginSecret: false })))
      })(given)
    ).pipe(
      Effect.provide(Layer.merge(backendLayer, Compression.layer)),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnv({ env: { ...process.env, OPENAI_API_KEY: key } })
      ),
      Effect.scoped,
      Effect.exit
    )

    return {
      outcome,
      entries,
      outputs: kitman.outputs,
      toolOutputs: model.outputs(),
      toolNamesSeen: model.toolNamesSeen(),
      toolTypesSeen: model.toolTypesSeen(),
      toolsSeen: model.toolsSeen(),
      conversation: model.conversation(),
      authorizations: model.authorizations(),
      websocketUpgrades: model.websocketUpgrades()
    }
  })

  return { run, engine, runnerId }
})

realEngineTests(it => {
  it.effect(
    'claims a Codex Step with only OPENAI_API_KEY and runs it in an Environment to its Output',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { completion, kitman, origin, outputs, ranIn, authorizations, websocketUpgrades } =
          yield* claimedCodexStep([
            codexShell('echo edited >feature.txt && tr a-z A-Z <feature.txt >shell.txt'),
            codexSubmitOutput
          ])

        expect(completion.outcome).toEqual(expect.objectContaining({ status: 'completed' }))
        expect(outputs).toEqual(['{"output":{"done":true}}'])
        expect(yield* origin.git('show', 'worked:feature.txt')).toBe('edited')
        expect(yield* origin.git('show', 'worked:shell.txt')).toBe('EDITED')
        expect(ranIn).toEqual(['vm'])
        expect(new Set(authorizations)).toEqual(new Set([`Bearer ${key}`]))
        expect(websocketUpgrades).toEqual([])
        expect(
          kitman.calls.findLast(({ route }) => route === `POST /v1/runners/${runnerId}/heartbeat`)?.body
        ).toMatchObject({
          appliedSettings: { sandbox: 'vm' },
          capabilities: { harnessWaysInVm: { codex: ['api_key'] } }
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'leaves OPENAI_API_KEY nowhere in the Environment while Egress swaps its reference on the way out',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const machines = yield* Machines
        const found = new Map<'planted' | 'reference', string>()

        const { completion, authorizations } = yield* claimedCodexStep(
          [codexShell('env >held.txt'), codexSubmitOutput],
          (call, environment) =>
            call === 0
              ? Effect.void
              : Effect.gen(function* () {
                  found.set(
                    'reference',
                    yield* machines.shell(environment, holding('secret://runner/OPENAI_API_KEY'), '0')
                  )
                  found.set('planted', yield* machines.shell(environment, holding(key), '0'))
                }).pipe(Effect.orDie)
        )

        expect(completion.outcome).toEqual(expect.objectContaining({ status: 'completed' }))
        expect(new Set(authorizations)).toEqual(new Set([`Bearer ${key}`]))
        expect(found.get('planted')).toBe('')
        expect(found.get('reference')).toMatch(/^file .*held\.txt$/mu)
        expect(found.get('reference')).toContain('process environ')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'resumes a Codex Step whose Environment is deleted with its edits and rollout session, on another Runner',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const first = yield* codexStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const work = agentWork(origin, {
          brief: {
            stepAttemptId: 'ignored',
            harness: 'codex',
            model: 'gpt-5',
            prompt: 'Do the work.',
            outputSchema: { type: 'object' }
          }
        })

        const codexWork = { ...work, brief: { ...work.brief, stepAttemptId: work.id } }

        const { checkpoints, last } = keptCheckpoints()

        const sessionSays = (text: string) =>
          Effect.gen(function* () {
            const content = last()?.session?.content

            if (content === undefined) return false

            return new TextDecoder().decode(yield* (yield* Compression).decompress(content)).includes(text)
          }).pipe(Effect.provide(Compression.layer), Effect.orDie)

        const lost = yield* first.run(codexWork, {
          checkpoints,
          calls: [codexShell('echo saved >added.txt && printf "checkpoint %s 42\\n" marker'), codexShell('true')],
          before: (call, environment) =>
            call === 1
              ? sessionSays('checkpoint marker 42').pipe(
                  Effect.repeat({ until: said => said, schedule: Schedule.spaced('200 millis') }),
                  Effect.andThen(Effect.orDie(first.engine.remove(environment)))
                )
              : Effect.void
        })

        expect(lost.outcome).toEqual(Exit.fail(expect.any(CheckEnvironmentLost)))
        expect(last()?.session?.name).toMatch(/^rollout-.*\.jsonl$/u)

        const second = yield* codexStepsOn

        const resumed = yield* second.run(codexWork, {
          checkpoints,
          calls: [
            codexShell(
              'cat added.txt; ls ~/.codex/sessions/*/*/*/*.jsonl | wc -l; test ! -e ~/.codex/auth.json && echo no-auth-json'
            ),
            codexSubmitOutput
          ]
        })

        expect(second.runnerId).not.toBe(first.runnerId)
        expect(resumed.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(resumed.entries).toContainEqual({ kind: 'lifecycle', state: 'resumed' })
        expect(resumed.conversation).toContain('checkpoint marker 42')
        expect(resumed.toolOutputs[0]).toContain('saved')
        expect(resumed.toolOutputs[0]).toContain('no-auth-json')
        expect(new Set(resumed.authorizations)).toEqual(new Set([`Bearer ${key}`]))
        expect(yield* origin.changed('worked')).toEqual(['A\tadded.txt'])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'sends no web search tool when a policy blocks it for a Codex Step in an Environment, and sends it when unblocked',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run } = yield* codexStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const hasWebSearch = (tools: readonly { readonly type?: string; readonly name?: string }[]) =>
          tools.some(
            tool =>
              tool.type === 'web_search' ||
              tool.type === 'web_search_preview' ||
              tool.name === 'web_search' ||
              tool.name === 'web_search_preview'
          )

        const codexUnit = (branch: string, policies?: ReturnType<typeof agentWork>['policies']) => {
          const work = agentWork(origin, {
            branch,
            ...(policies === undefined ? undefined : { policies }),
            brief: {
              stepAttemptId: 'ignored',
              harness: 'codex',
              model: 'gpt-5',
              prompt: 'Do the work.',
              outputSchema: { type: 'object' }
            }
          })

          return { ...work, brief: { ...work.brief, stepAttemptId: work.id } }
        }

        const unblocked = yield* run(
          { ...codexUnit('unblocked'), runId: `run-codex-unblocked-${SecureRandom.uuidV4Unsafe().slice(0, 8)}` },
          { calls: [codexSubmitOutput] }
        )

        expect(unblocked.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(
          hasWebSearch(unblocked.toolsSeen),
          `unblocked tools: ${encodeUnknownJsonStringSync(unblocked.toolsSeen)}`
        ).toBe(true)

        const blocked = yield* run(
          {
            ...codexUnit('blocked', { webSearch: { level: 'workspace' } }),
            runId: `run-codex-blocked-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
          },
          { calls: [codexSubmitOutput] }
        )

        expect(blocked.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(
          hasWebSearch(blocked.toolsSeen),
          `blocked tools: ${encodeUnknownJsonStringSync(blocked.toolsSeen)}`
        ).toBe(false)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})

import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { AgentBackend } from '@kitman/agent-runtime/agent-backend'
import { agentStepExecutor } from '@kitman/agent-runtime/agent-step-executor'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { makeCheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { runCommand } from '@kitman/agent-runtime/command'
import { dockerHome } from '@kitman/agent-runtime/docker-sandbox'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { signedFor, testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { parkedStep } from '@kitman/agent-runtime/environment/parked-step'
import type { StepEnvironments } from '@kitman/agent-runtime/environment/step-environment'
import { CheckEnvironmentLost } from '@kitman/agent-runtime/environment-shell'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { herdrCoreAgentBackendLayer } from '@kitman/agent-runtime/herdr-core-agent-backend'
import { herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { agentStepSandboxPolicy, runnerStepAttemptFromAgentStep } from '@kitman/agent-runtime/herdr-executor'
import { kitmanMcpPreflight } from '@kitman/agent-runtime/kitman-mcp-preflight'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import { stepProcessesLayer } from '@kitman/agent-runtime/step-processes'
import { Compression } from '@kitman/core/compression'
import { encodeJsonStringSync } from '@kitman/core/json'
import { mintStepCredential } from '@kitman/core/step-brief'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { ChildProcessSpawner } from 'effect/process'
import * as Schedule from 'effect/Schedule'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Kitman is a real TLS server for Environments
import { createServer } from 'node:https'
import { DatabaseSync } from 'node:sqlite'
import { agentWork, fakeStepKitman, holding, keptCheckpoints } from './agent-steps.test-support'
import { agentStepRan } from './commands'
import {
  dockerObstacle,
  EngineFilesUnderTest,
  kitmanImage,
  Machines,
  realEngineTests
} from './environments.test-support'
import { type ChatCall, fakeChatModel } from './fake-chat-model.test-support'
import { compiledKitman } from './harnesses.test-support'
import { codexModelHost, loopbackAddress, onHttpsPort } from './model-host.test-support'
import { runnerHarnesses } from './runner-harnesses.test-support'
import { freePort } from './user-unit'

type ChatHarness = 'pi' | 'opencode'

const key = 'sk-proj-planted-chat-key-of-the-runner-9f4e'

const piShell = (command: string): ChatCall => ({ tool: 'bash', input: { command } })

const opencodeShell = (command: string): ChatCall => ({ tool: 'shell', input: { command } })

const submitOutput: ChatCall = {
  tool: 'submit_output',
  input: { output: { done: true } }
}

const carriesOn = [
  'Kitman paused this Step while it waited for an answer from a person.',
  'Kitman moved this Step to another machine after the last one stopped.'
]

/** Writes the custom provider settings pointing at `https://api.openai.com/v1` with an env-var API key reference. */
const writeProviderConfig = (harness: ChatHarness, configDir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (harness === 'pi') {
      yield* fs.makeDirectory(`${configDir}/agent`, { recursive: true })
      yield* fs.writeFileString(
        `${configDir}/agent/models.json`,
        encodeJsonStringSync({
          providers: {
            kitman: {
              baseUrl: `https://${codexModelHost}/v1`,
              api: 'openai-completions',
              apiKey: '$OPENAI_API_KEY',
              authHeader: true,
              models: [{ id: 'fake-model' }]
            }
          }
        })
      )

      return
    }

    const opencodeDir = `${dockerHome(configDir)}/.config/opencode`
    yield* fs.makeDirectory(opencodeDir, { recursive: true })
    yield* fs.writeFileString(
      `${opencodeDir}/opencode.json`,
      encodeJsonStringSync({
        model: 'kitman/fake-model',
        providers: {
          kitman: {
            env: ['OPENAI_API_KEY'],
            package: '@opencode/ai/providers/openai-compatible',
            settings: { baseURL: `https://${codexModelHost}/v1` },
            models: { 'fake-model': {} }
          }
        }
      })
    )
  })

/** Runs Pi or OpenCode Steps on this machine in real VMs, with a fake Chat Completions server and fake Kitman. */
const chatStepsOn = (harness: ChatHarness) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files = yield* EngineFilesUnderTest
    const image = yield* kitmanImage
    yield* compiledKitman(files)
    const harnesses = yield* runnerHarnesses()
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: `k-${harness}-` })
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

    yield* Effect.addFinalizer(() =>
      Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
    )

    const run = Effect.fnUntraced(function* (
      work: ReturnType<typeof agentWork>,
      {
        calls,
        before,
        checkpoints,
        operatorHome
      }: {
        readonly calls: readonly ChatCall[]
        readonly before?: (call: number, environment: string) => Effect.Effect<void>
        readonly checkpoints?: ReturnType<typeof keptCheckpoints>['checkpoints']
        readonly operatorHome?: string
      }
    ) {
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

      const model = yield* fakeChatModel(calls, {
        key,
        since: carriesOn,
        tls: signedFor(hostsAuthority, codexModelHost),
        before: call => Effect.flatMap(Effect.orDie(running), environment => before?.(call, environment) ?? Effect.void)
      })

      yield* onHttpsPort(modelAddress, model.port)

      const apiUrl = `https://kitman.test:${kitmanPort}`
      const workRoot = `${directory}/work`
      const home = operatorHome ?? `${directory}/home`
      yield* fs.makeDirectory(home, { recursive: true })
      const mounted = yield* harnesses([harness])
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

      const entries: { readonly kind: string; readonly state?: string; readonly providers?: readonly string[] }[] = []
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
            Effect.gen(function* () {
              if (stepSession.configDir !== undefined)
                yield* writeProviderConfig(harness, stepSession.configDir).pipe(
                  Effect.provideService(FileSystem.FileSystem, fs)
                )

              return yield* execute({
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
                    kitmanMcpPreflight(mcp, { cache: false }).pipe(
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
                    ),
                  session: stepSession
                },
                launched,
                checkHosts: [],
                sandbox: { backend: 'vm', policy },
                settled
              })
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
        conversation: model.conversation(),
        authorizations: model.authorizations()
      }
    })

    return { run, engine, runnerId, harnesses }
  })

const makeWork = (harness: ChatHarness, origin: Effect.Success<ReturnType<typeof checkedOrigin>>) => {
  const work = agentWork(origin, {
    brief: {
      stepAttemptId: 'ignored',
      harness,
      model: 'kitman/fake-model',
      prompt: 'Do the work.',
      outputSchema: { type: 'object' }
    }
  })

  return { ...work, brief: { ...work.brief, stepAttemptId: work.id } }
}

realEngineTests(it => {
  it.effect(
    'runs a Pi Step in an Environment with only OPENAI_API_KEY to its Output and never exposes the key',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const fs = yield* FileSystem.FileSystem
        const machines = yield* Machines
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const operatorHome = yield* fs.makeTempDirectoryScoped({ prefix: 'k-pi-op-' })
        yield* fs.makeDirectory(`${operatorHome}/.pi/agent`, { recursive: true })
        yield* fs.writeFileString(
          `${operatorHome}/.pi/agent/auth.json`,
          encodeJsonStringSync({
            'openai-codex': { type: 'oauth', access: 'oauth-token-never-copied', refresh: 'r', expires: 9999999999999 }
          })
        )

        const runner = yield* chatStepsOn('pi')
        const found = new Map<'planted' | 'reference', string>()

        const result = yield* runner.run(makeWork('pi', origin), {
          operatorHome,
          calls: [
            piShell('echo edited >feature.txt && env >held.txt && test ! -e ~/.pi/agent/auth.json && echo no-auth'),
            submitOutput
          ],
          before: (call, environment) =>
            call === 0
              ? Effect.void
              : Effect.gen(function* () {
                  found.set(
                    'reference',
                    yield* machines.shell(environment, holding('secret://runner/OPENAI_API_KEY'), '0')
                  )
                  found.set('planted', yield* machines.shell(environment, holding(key), '0'))
                }).pipe(Effect.orDie)
        })

        expect(result.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(result.outputs).toEqual(['{"output":{"done":true}}'])
        expect(result.toolOutputs[0]).toContain('no-auth')
        expect(yield* origin.git('show', 'worked:feature.txt')).toBe('edited')
        expect(new Set(result.authorizations)).toEqual(new Set([`Bearer ${key}`]))
        expect(found.get('planted')).toBe('')
        expect(found.get('reference')).toContain('process environ')
        expect(result.entries).toContainEqual({
          kind: 'login_only_providers_ignored',
          harness: 'pi',
          providers: ['openai-codex']
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'runs an OpenCode Step in an Environment with only OPENAI_API_KEY to its Output and never exposes the key',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const fs = yield* FileSystem.FileSystem
        const machines = yield* Machines
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const operatorHome = yield* fs.makeTempDirectoryScoped({ prefix: 'k-oc-op-' })
        yield* fs.makeDirectory(`${operatorHome}/.local/share/opencode`, { recursive: true })
        yield* fs.writeFileString(
          `${operatorHome}/.local/share/opencode/auth.json`,
          encodeJsonStringSync({
            'github-copilot': {
              type: 'oauth',
              access: 'oauth-token-never-copied',
              refresh: 'r',
              expires: 9999999999999
            }
          })
        )

        const runner = yield* chatStepsOn('opencode')
        const found = new Map<'planted' | 'reference', string>()

        const result = yield* runner.run(makeWork('opencode', origin), {
          operatorHome,
          calls: [
            opencodeShell(
              'echo edited >feature.txt && env >held.txt && test ! -e ~/.local/share/opencode/auth.json && test ! -e "${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json" && echo no-auth'
            ),
            submitOutput
          ],
          before: (call, environment) =>
            call === 0
              ? Effect.void
              : Effect.gen(function* () {
                  found.set(
                    'reference',
                    yield* machines.shell(environment, holding('secret://runner/OPENAI_API_KEY'), '0')
                  )
                  found.set('planted', yield* machines.shell(environment, holding(key), '0'))
                }).pipe(Effect.orDie)
        })

        expect(result.outcome).toEqual(Exit.succeed(expect.objectContaining({ status: 'completed' })))
        expect(result.outputs).toEqual(['{"output":{"done":true}}'])
        expect(result.toolOutputs[0]).toContain('no-auth')
        expect(yield* origin.git('show', 'worked:feature.txt')).toBe('edited')
        expect(new Set(result.authorizations)).toEqual(new Set([`Bearer ${key}`]))
        expect(found.get('planted')).toBe('')
        expect(found.get('reference')).toContain('process environ')
        expect(result.entries).toContainEqual({
          kind: 'login_only_providers_ignored',
          harness: 'opencode',
          providers: ['github-copilot']
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'resumes a Pi Step whose Environment is deleted with its edits and session file, on another Runner',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const first = yield* chatStepsOn('pi')
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = makeWork('pi', origin)
        const { checkpoints, last } = keptCheckpoints()

        const sessionSays = (text: string) =>
          Effect.gen(function* () {
            const content = last()?.session?.content

            if (content === undefined) return false

            return new TextDecoder().decode(yield* (yield* Compression).decompress(content)).includes(text)
          }).pipe(Effect.provide(Compression.layer), Effect.orDie)

        const lost = yield* first.run(work, {
          checkpoints,
          calls: [piShell('echo saved >added.txt && printf "checkpoint %s 42\\n" marker'), piShell('true')],
          before: (call, environment) =>
            call === 1
              ? sessionSays('checkpoint marker 42').pipe(
                  Effect.repeat({ until: said => said, schedule: Schedule.spaced('200 millis') }),
                  Effect.timeout('60 seconds'),
                  Effect.orDie,
                  Effect.andThen(Effect.orDie(first.engine.remove(environment)))
                )
              : Effect.void
        })

        expect(lost.outcome).toEqual(Exit.fail(expect.any(CheckEnvironmentLost)))
        expect(last()?.session?.name).toMatch(/\.jsonl$/u)

        const second = yield* chatStepsOn('pi')

        const resumed = yield* second.run(work, {
          checkpoints,
          calls: [
            piShell(
              'cat added.txt; test ! -e ~/.pi/agent/auth.json && (test ! -e "$PI_CODING_AGENT_DIR/auth.json" || [ "$(tr -d "[:space:]" < "$PI_CODING_AGENT_DIR/auth.json")" = "{}" ]) && echo no-auth-json'
            ),
            submitOutput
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )

  it.effect(
    'resumes an OpenCode Step whose Environment is deleted from a consistent opencode.db snapshot, on another Runner',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const fs = yield* FileSystem.FileSystem
        const first = yield* chatStepsOn('opencode')
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = makeWork('opencode', origin)
        const { checkpoints, last } = keptCheckpoints()

        const sessionHas = (text: string) =>
          Effect.gen(function* () {
            const content = last()?.session?.content

            if (content === undefined) return false
            const bytes = yield* (yield* Compression).decompress(content)
            const temp = yield* fs.makeTempDirectoryScoped({ prefix: 'k-oc-chk-' })
            const file = `${temp}/opencode.db`
            yield* fs.writeFile(file, bytes)
            const db = new DatabaseSync(file, { readOnly: true })

            try {
              const hasPart =
                db.prepare("select 1 from sqlite_master where type = 'table' and name = 'session_part'").get() !==
                undefined

              const hasMessage =
                db.prepare("select 1 from sqlite_master where type = 'table' and name = 'session_message'").get() !==
                undefined

              const inPart =
                hasPart &&
                db.prepare('select 1 from session_part where data like ? limit 1').get(`%${text}%`) !== undefined

              const inMessage =
                hasMessage &&
                db.prepare('select 1 from session_message where data like ? limit 1').get(`%${text}%`) !== undefined

              return inPart || inMessage
            } finally {
              db.close()
            }
          }).pipe(Effect.scoped, Effect.provide(Compression.layer), Effect.orDie)

        const opencodeProgram = (yield* first.harnesses(['opencode'])).harnesses.opencode?.program

        if (opencodeProgram === undefined) return expect.unreachable()

        const plantedAuthPartA = 'planted-auth-secret-'
        const plantedAuthPartB = 'never-copy-9c4f'
        const plantedAuthSecret = `${plantedAuthPartA}${plantedAuthPartB}`

        // Split the literal across shell quotes so `session_part` never records it; only `credential` holds the secret.
        const lost = yield* first.run(work, {
          checkpoints,
          calls: [
            opencodeShell(
              `secret='${plantedAuthPartA}''${plantedAuthPartB}' && printf '[{"id":"cred-planted-test","integrationID":"openrouter","label":"planted","value":{"type":"key","key":"%s"},"active":false}]' "$secret" >/tmp/planted-auth.json && '${opencodeProgram}' auth import /tmp/planted-auth.json --standalone && rm -f /tmp/planted-auth.json && echo saved >added.txt && printf "checkpoint %s 42\\n" marker`
            ),
            opencodeShell('true')
          ],
          before: (call, environment) =>
            call === 1
              ? sessionHas('checkpoint marker 42').pipe(
                  Effect.repeat({ until: said => said, schedule: Schedule.spaced('200 millis') }),
                  Effect.timeout('60 seconds'),
                  Effect.orDie,
                  Effect.andThen(Effect.orDie(first.engine.remove(environment)))
                )
              : Effect.void
        })

        expect(lost.outcome).toEqual(Exit.fail(expect.any(CheckEnvironmentLost)))
        expect(lost.toolOutputs[0]).toContain('Imported 1 credential')
        expect(last()?.session?.name).toBe('opencode.db')

        // Confirm the checkpointed snapshot has zero auth rows and zero raw secret bytes.
        const snapshotBytes = last()?.session?.content

        if (snapshotBytes === undefined) return expect.unreachable()

        const decompressedSnapshot = yield* Effect.flatMap(Compression, c => c.decompress(snapshotBytes)).pipe(
          Effect.provide(Compression.layer)
        )

        expect(Buffer.from(decompressedSnapshot).includes(Buffer.from(plantedAuthSecret))).toBe(false)
        const checkTemp = yield* fs.makeTempDirectoryScoped({ prefix: 'k-oc-auth-' })
        const checkFile = `${checkTemp}/opencode.db`
        yield* fs.writeFile(checkFile, decompressedSnapshot)
        const checkDb = new DatabaseSync(checkFile, { readOnly: true })

        try {
          const hasCredentialTable =
            checkDb.prepare("select 1 from sqlite_master where type = 'table' and name = 'credential'").get() !==
            undefined

          expect(hasCredentialTable).toBe(true)

          for (const table of ['account', 'account_state', 'control_account', 'credential', 'env_secret']) {
            const exists =
              checkDb.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(table) !== undefined

            if (exists) expect(checkDb.prepare(`select count(*) as c from "${table}"`).get()).toEqual({ c: 0 })
          }
        } finally {
          checkDb.close()
        }

        const second = yield* chatStepsOn('opencode')

        const resumed = yield* second.run(work, {
          checkpoints,
          calls: [
            opencodeShell(
              'cat added.txt; test ! -e ~/.local/share/opencode/auth.json && test ! -e "${XDG_DATA_HOME:-$HOME/.local/share}/opencode/auth.json" && echo no-auth-json'
            ),
            submitOutput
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 300_000 }
  )
})

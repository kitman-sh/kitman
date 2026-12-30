import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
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
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { herdrCoreAgentBackendLayer } from '@kitman/agent-runtime/herdr-core-agent-backend'
import { herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { agentStepSandboxPolicy, runnerStepAttemptFromAgentStep } from '@kitman/agent-runtime/herdr-executor'
import { kitmanMcpPreflight } from '@kitman/agent-runtime/kitman-mcp-preflight'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import { stepProcessesLayer } from '@kitman/agent-runtime/step-processes'
import { Compression } from '@kitman/core/compression'
import { mintStepCredential } from '@kitman/core/step-brief'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import * as Layer from 'effect/Layer'
import { ChildProcessSpawner } from 'effect/process'
import * as Schema from 'effect/Schema'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Kitman is a real TLS server for Environments
import { createServer as createSecureServer } from 'node:https'
import { agentWork, fakeStepKitman, runsInShell, submitsOutput } from './agent-steps.test-support'
import { agentStepRan } from './commands'
import {
  dockerObstacle,
  EngineFilesUnderTest,
  images,
  kitmanImage,
  Machines,
  realEngineTests
} from './environments.test-support'
import type { ClaudeCall } from './fake-claude-model.test-support'
import { runnerHarnesses } from './runner-harnesses.test-support'
import { pullImage } from './shared-images.test-support'
import { freePort } from './user-unit'

const modelHost = 'api.anthropic.com'

const platformHost = 'platform.claude.com'

const runnerKeyMustNotBeUsed = 'sk-ant-api03-runner-key-must-not-be-used'

/** Forwards `address`:443 to `port` on this machine so unmodified Claude Code can hit the fake server on 443. */
const onHttpsPort = (address: string, port: number) =>
  Effect.gen(function* () {
    const name = `kitman-test-claude-https-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
    yield* pullImage(images.alpine)
    yield* Effect.acquireRelease(
      runCommand('docker', [
        'run',
        '--detach',
        '--rm',
        '--network',
        'host',
        '--name',
        name,
        images.alpine,
        'nc',
        '-lk',
        '-s',
        address,
        '-p',
        '443',
        '-e',
        'nc',
        '127.0.0.1',
        String(port)
      ]),
      () => Effect.ignore(runCommand('docker', ['rm', '--force', name]))
    )
  })

const randomLoopback = () => `127.${[...SecureRandom.randomBytesUnsafe(3)].map(byte => 1 + (byte % 254)).join('.')}`

const Block = Schema.Struct({
  type: Schema.String,
  content: Schema.optionalKey(Schema.Json),
  text: Schema.optionalKey(Schema.String)
})

const MessagesBody = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) }))),
  messages: Schema.Array(Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Block)]) }))
})

const eventsOf = (id: number, call: ClaudeCall | undefined) => {
  const [block, delta, stop_reason] =
    call === undefined
      ? [{ type: 'text', text: '' }, { type: 'text_delta', text: 'done' }, 'end_turn']
      : [
          { type: 'tool_use', id: `toolu_${id}`, name: call.tool, input: {} },
          { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
          'tool_use'
        ]

  const usage = {
    input_tokens: 100 + id,
    cache_creation_input_tokens: 10 + id,
    cache_read_input_tokens: 1000 + id,
    output_tokens: 5 + id
  }

  const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model: 'fake-model', content: [] }

  return [
    {
      type: 'message_start',
      message: { ...message, stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } }
    },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason, stop_sequence: null },
      usage: { output_tokens: usage.output_tokens }
    },
    { type: 'message_stop' }
  ]
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

/**
 * Runs a real Claude Code Step in `vm` with `wayIn: 'subscription'`.
 *
 * `api.anthropic.com` and `platform.claude.com` present certificates signed by the Runner's authority (which the VM
 * trusts directly), while Egress's `upstreamCA` is a completely different CA (`hostsAuthority`). So if Egress ever tried
 * to decrypt either host, the TLS handshake would fail immediately.
 */
const runSubscriptionStep = Effect.fnUntraced(function* (options: {
  readonly loginJson: Schema.Json
  readonly calls: readonly ClaudeCall[]
  readonly expectBearer: string
  readonly refuseWith?: { readonly status: number; readonly message: string }
  readonly oauthRefresh?: {
    readonly expectRefreshToken: string
    readonly newAccessToken: string
    readonly newRefreshToken: string
  }
  readonly before?: (call: number, environment: string) => Effect.Effect<void>
}) {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const image = yield* kitmanImage
  const harnesses = yield* runnerHarnesses()
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sub-' })
  const loginDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sub-login-' })
  const loginPath = `${loginDir}/claude.json`
  yield* fs.writeFileString(
    loginPath,
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Json))(options.loginJson),
    { mode: 0o600 }
  )

  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const authorityDir = `${directory}/authority`
  const authority = yield* runnerAuthority(authorityDir)
  // Deliberately different from the authority that signs api.anthropic.com and platform.claude.com.
  const hostsAuthority = testAuthority('Decrypted hosts authority')

  const modelAddress = randomLoopback()
  const platformAddress = randomLoopback()

  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)

  yield* startEgress({
    files: egressFiles,
    port: yield* freePort(`egress-${runnerId}`),
    authorities: authorityDir,
    upstreamCA: hostsAuthority.certPem,
    lookup: host => {
      if (host === modelHost) return Effect.succeed([modelAddress])

      if (host === platformHost) return Effect.succeed([platformAddress])

      return host === 'kitman.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
    },
    addressGuard: { allowedDomains: ['127.0.0.1', modelAddress, platformAddress] },
    report: () => Effect.void
  })

  const origin = yield* checkedOrigin({ main: {}, feature: {} })
  const work = agentWork(origin, { wayIn: 'subscription' })

  const stepCredential = mintStepCredential('secret-of-the-test', {
    stepAttemptId: work.id,
    leaseId: work.lease.leaseId,
    fencingToken: work.lease.fencingToken
  })

  const kitman = fakeStepKitman(() => stepCredential)

  const kitmanPort = yield* Effect.flatMap(
    listening(createSecureServer(signedFor(hostsAuthority, 'kitman.test'), kitman.answer)),
    portOf
  )

  const seenHeaders: Array<{ readonly auth: string | undefined; readonly apiKey: string | undefined }> = []
  const seenToolNames: string[] = []
  const oauthBodies: string[] = []
  let outputs: readonly string[] = []
  let answered = 0

  // api.anthropic.com signed by runnerAuthority (passthrough only — Egress trusts hostsAuthority instead!).
  const modelCert = signedFor({ certPem: authority.certificate, keyPem: authority.key }, modelHost)

  const modelServices = yield* Layer.build(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1', tls: modelCert }))

  yield* Context.get(modelServices, HttpServer.HttpServer)
    .serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest

        if (!/^\/v1\/messages(?:\?|$)/u.test(request.url)) return HttpServerResponse.empty({ status: 404 })

        seenHeaders.push({
          auth: request.headers.authorization,
          apiKey: request.headers['x-api-key']
        })

        if (options.refuseWith !== undefined)
          return HttpServerResponse.jsonUnsafe(
            { type: 'error', error: { type: 'authentication_error', message: options.refuseWith.message } },
            { status: options.refuseWith.status }
          )

        if (request.headers.authorization !== `Bearer ${options.expectBearer}`)
          return HttpServerResponse.jsonUnsafe(
            { type: 'error', error: { type: 'authentication_error', message: 'unexpected bearer token' } },
            { status: 401 }
          )

        const { messages, tools = [] } = yield* HttpServerRequest.schemaBodyJson(MessagesBody)

        for (const tool of tools) if (tool.name !== undefined) seenToolNames.push(tool.name)

        const results = messages
          .flatMap(({ content }) => (Array.isArray(content) ? content : [{ type: 'text', text: content }]))
          .filter(({ type }) => type === 'tool_result')
          .map(({ content }) => JSON.stringify(content ?? null))

        const at = results.length
        const call = options.calls[at]
        const isAgent = call !== undefined && tools.some(({ name }) => name === call.tool)

        if (results.length > outputs.length) outputs = results

        if (isAgent && options.before !== undefined) {
          const envs = yield* Effect.orDie(engine.list({ runnerId, kind: 'agent' }))
          yield* options.before(at, envs[0]?.id ?? '')
        }

        answered += 1

        return HttpServerResponse.text(eventsOf(answered, isAgent ? call : undefined), {
          contentType: 'text/event-stream'
        })
      }).pipe(Effect.catch(error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 }))))
    )
    .pipe(Effect.provide(modelServices))

  const modelAddr = Context.get(modelServices, HttpServer.HttpServer).address

  if (!('port' in modelAddr)) return yield* Effect.die('No model port')
  yield* onHttpsPort(modelAddress, modelAddr.port)

  // platform.claude.com signed by runnerAuthority (passthrough only — Egress trusts hostsAuthority instead!).
  const platformCert = signedFor({ certPem: authority.certificate, keyPem: authority.key }, platformHost)

  const platformServices = yield* Layer.build(
    BunHttpServer.layer({ port: 0, hostname: '127.0.0.1', tls: platformCert })
  )

  yield* Context.get(platformServices, HttpServer.HttpServer)
    .serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const body = yield* request.text
        oauthBodies.push(`${request.method} ${request.url} ${body}`)

        if (options.oauthRefresh !== undefined && request.url.includes('/oauth/token')) {
          return HttpServerResponse.jsonUnsafe({
            token_type: 'Bearer',
            access_token: options.oauthRefresh.newAccessToken,
            refresh_token: options.oauthRefresh.newRefreshToken,
            expires_in: 3600,
            scope: 'user:inference user:profile'
          })
        }

        return HttpServerResponse.empty({ status: 404 })
      })
    )
    .pipe(Effect.provide(platformServices))

  const platformAddr = Context.get(platformServices, HttpServer.HttpServer).address

  if (!('port' in platformAddr)) return yield* Effect.die('No platform port')
  yield* onHttpsPort(platformAddress, platformAddr.port)

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)
  const environments = makeCheckEnvironments({ engine, runnerId, noteKey: 'note-key' })
  const session = `kitman-test-${runnerId}`

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const apiUrl = `https://kitman.test:${kitmanPort}`
  const workRoot = `${directory}/work`
  const home = `${directory}/home`
  yield* fs.makeDirectory(home, { recursive: true })
  const mounted = yield* harnesses(['claude'])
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

  const stepEnvs = {
    engine,
    files,
    environments,
    certificate: Effect.succeed(authority.certificate),
    harnesses,
    budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 1024 ** 3 }),
    image,
    login: { directory: loginDir, file: 'claude.json' }
  }

  const backendLayer = herdrCoreAgentBackendLayer({
    home,
    sandboxBackends: ['vm'],
    environments: stepEnvs,
    outputPollMs: 500,
    idleGraceMs: 60_000
  }).pipe(
    Layer.provide(herdrCoreLayer({ session })),
    Layer.provide(stepProcessesLayer),
    Layer.provide(BunServices.layer)
  )

  const settled = Effect.sync(() => kitman.outputs.length > 0)
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const outcome = yield* AgentBackend.use(({ execute }) =>
    agentStepExecutor({
      rootDir: workRoot,
      home,
      sandbox: 'vm',
      heartbeat: () => Effect.map(settled, outputSubmitted => ({ settled: false, outputSubmitted })),
      transcripts: () => Effect.void,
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
            apiUrl,
            wayIn: 'subscription',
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
    // ANTHROPIC_API_KEY is set on the Runner to prove a subscription Step never sends or decrypts with it.
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: { ANTHROPIC_API_KEY: runnerKeyMustNotBeUsed, PATH: yield* Config.String('PATH') } })
    ),
    Effect.provide(Layer.merge(backendLayer, Compression.layer)),
    Effect.scoped
  )

  return {
    outcome,
    outputs: kitman.outputs,
    toolOutputs: outputs,
    seenHeaders,
    seenToolNames,
    oauthBodies,
    policy,
    loginAfter: yield* fs.readFileString(loginPath),
    loginDirEntries: yield* fs.readDirectory(loginDir)
  }
})

realEngineTests(it => {
  it.effect(
    'starts Claude Code with a setup token from a read-only mount, leaves no copy outside it, and decrypts neither host',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const machines = yield* Machines
        const setupToken = 'sk-ant-oat01-planted-setup-token-0123456789abcdef'
        let copiesOutside = ''

        const { outcome, outputs, seenHeaders, policy, toolOutputs } = yield* runSubscriptionStep({
          loginJson: { kind: 'setup_token', token: setupToken },
          expectBearer: setupToken,
          calls: [
            runsInShell(
              [
                'if touch /opt/kitman-login/probe 2>/dev/null; then echo writable; else echo readonly; fi',
                'code=$(curl -sS -o /dev/null -w "%{http_code}" --max-time 3 https://claude.ai/ 2>/dev/null || echo failed); echo "claude_ai=$code"'
              ].join('\n')
            ),
            submitsOutput
          ],
          before: (call, environment) =>
            call === 0
              ? machines
                  .shell(
                    environment,
                    `export LC_ALL=C
part='${setupToken.slice(0, 8)}''${setupToken.slice(8)}'
grep -rlsF --exclude-dir=proc --exclude-dir=sys --exclude-dir=kitman-login --devices=skip -e "$part" / || true`,
                    '0'
                  )
                  .pipe(
                    Effect.orDie,
                    Effect.tap(found => Effect.sync(() => void (copiesOutside = found.trim())))
                  )
              : Effect.void
        })

        expect(outcome).toMatchObject({ status: 'completed' })
        expect(outputs).toEqual(['{"output":{"done":true}}'])
        expect(copiesOutside).toBe('')
        expect(toolOutputs[0]).toContain('readonly')
        expect(toolOutputs[0]).toMatch(/claude_ai=(403|failed)/u)
        expect(seenHeaders.length).toBeGreaterThan(0)

        for (const header of seenHeaders) {
          expect(header.auth).toBe(`Bearer ${setupToken}`)
          expect(header.apiKey).toBeUndefined()
        }

        const hosts = policy.network === 'open' ? [] : policy.network.hosts
        expect(hosts).toEqual(expect.arrayContaining([modelHost, platformHost]))
        expect(hosts).not.toContain('claude.ai')
        expect(hosts).not.toContain('console.anthropic.com')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'writes a normal login renewal by Claude Code through to the Runner file, with no connector tools offered',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const oldAccess = 'sk-ant-oat01-expired-access-0123456789abcdef'
        const oldRefresh = 'sk-ant-ort01-initial-refresh-0123456789abcdef'
        const newAccess = 'sk-ant-oat01-renewed-access-fedcba9876543210'
        const newRefresh = 'sk-ant-ort01-renewed-refresh-fedcba9876543210'

        const { outcome, outputs, seenHeaders, seenToolNames, oauthBodies, loginAfter } = yield* runSubscriptionStep({
          loginJson: {
            kind: 'normal',
            claudeAiOauth: {
              accessToken: oldAccess,
              refreshToken: oldRefresh,
              expiresAt: (yield* Clock.currentTimeMillis) - 60_000,
              scopes: ['user:inference', 'user:profile']
            }
          },
          expectBearer: newAccess,
          oauthRefresh: {
            expectRefreshToken: oldRefresh,
            newAccessToken: newAccess,
            newRefreshToken: newRefresh
          },
          calls: [submitsOutput]
        })

        expect(outcome).toMatchObject({ status: 'completed' })
        expect(outputs).toEqual(['{"output":{"done":true}}'])
        expect(oauthBodies.some(call => call.includes('/oauth/token') && call.includes(oldRefresh))).toBe(true)
        expect(seenHeaders.length).toBeGreaterThan(0)
        expect(seenHeaders.every(header => header.auth === `Bearer ${newAccess}` && header.apiKey === undefined)).toBe(
          true
        )
        expect(seenToolNames.filter(name => /claude_ai|gmail|drive|slack|mail/iu.test(name))).toEqual([])
        expect(loginAfter).toContain(newAccess)
        expect(loginAfter).toContain(newRefresh)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'puts Claude Code on hold with login_refused when its subscription login is refused',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const setupToken = 'sk-ant-oat01-revoked-setup-token-0123456789abcdef'

        const { outcome } = yield* runSubscriptionStep({
          loginJson: { kind: 'setup_token', token: setupToken },
          expectBearer: setupToken,
          refuseWith: { status: 401, message: 'OAuth token revoked · Please run /login' },
          calls: [submitsOutput]
        })

        expect(outcome).toMatchObject({
          status: 'failed',
          harnessHold: { reason: 'login_refused' }
        })
        expect('harnessHold' in outcome ? outcome.harnessHold : undefined).not.toHaveProperty('scope')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})

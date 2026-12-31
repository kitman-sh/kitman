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
import { agentWork, fakeStepKitman } from './agent-steps.test-support'
import { agentStepRan } from './commands'
import { dockerObstacle, EngineFilesUnderTest, kitmanImage, realEngineTests } from './environments.test-support'
import type { CodexCall } from './fake-codex-model.test-support'
import { fakeLoginFile, fakeSignIn } from './fake-sign-in.test-support'
import { loopbackAddress, onHttpsPort } from './model-host.test-support'
import { runnerHarnesses } from './runner-harnesses.test-support'
import { freePort } from './user-unit'

const chatgptHost = 'chatgpt.com'

const authHost = 'auth.openai.com'

const runnerKeyMustNotBeUsed = 'sk-proj-runner-key-must-not-be-used'

const codexSubmitOutput: CodexCall = {
  namespace: 'mcp__kitman',
  tool: 'submit_output',
  input: { output: { done: true } }
}

const Tool = Schema.Struct({
  type: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.optionalKey(Schema.String) })))
})

const ResponsesRequest = Schema.Struct({
  tools: Schema.optionalKey(Schema.Array(Tool)),
  input: Schema.Array(
    Schema.Struct({
      type: Schema.optionalKey(Schema.String),
      role: Schema.optionalKey(Schema.String),
      content: Schema.optionalKey(Schema.Json),
      output: Schema.optionalKey(Schema.Json)
    })
  )
})

const offersTool = (tools: readonly (typeof Tool.Type)[], call: CodexCall) =>
  call.namespace === undefined
    ? tools.some(({ type, name }) => type !== 'namespace' && name === call.tool)
    : tools.some(
        ({ type, name, tools: nested = [] }) =>
          type === 'namespace' && name === call.namespace && nested.some(entry => entry.name === call.tool)
      )

const eventsOf = (id: number, call: CodexCall | undefined) => {
  const item =
    call === undefined
      ? {
          type: 'message',
          id: `msg_${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'done', annotations: [] }]
        }
      : {
          type: 'function_call',
          id: `fc_${id}`,
          call_id: `call_${id}`,
          ...(call.namespace === undefined ? undefined : { namespace: call.namespace }),
          name: call.tool,
          arguments: JSON.stringify(call.input)
        }

  const usage = { input_tokens: 100 + id, output_tokens: 5 + id, total_tokens: 105 + id }

  return [
    { type: 'response.created', response: { id: `resp_${id}` } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id: `resp_${id}`, status: 'completed', output: [item], usage } }
  ]
    .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('')
}

/**
 * Sets up a fake `chatgpt.com` Responses API server and a fake `auth.openai.com` sign-in server signed by the Runner's
 * authority (different from Egress's `upstreamCA`, proving neither host is TLS-decrypted), plus a shared writable Codex
 * login directory.
 */
const makeCodexLoginHarness = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const image = yield* kitmanImage
  const harnesses = yield* runnerHarnesses()
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-codex-sub-' })
  const loginDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-codex-login-' })
  yield* fs.chmod(loginDir, 0o700)
  const loginPath = `${loginDir}/auth.json`
  yield* fs.writeFileString(loginPath, fakeLoginFile, { mode: 0o600 })

  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const authorityDir = `${directory}/authority`
  const authority = yield* runnerAuthority(authorityDir)
  // Deliberately different from the authority signing chatgpt.com and auth.openai.com.
  const hostsAuthority = testAuthority('Decrypted hosts authority')

  const chatgptAddress = yield* loopbackAddress
  const authAddress = yield* loopbackAddress
  const signIn = fakeSignIn()

  const egressFiles = egressFilesIn(`${directory}/egress`)
  yield* fs.makeDirectory(egressFiles.directory)

  yield* startEgress({
    files: egressFiles,
    port: yield* freePort(`egress-${runnerId}`),
    authorities: authorityDir,
    upstreamCA: hostsAuthority.certPem,
    lookup: host => {
      if (host === chatgptHost) return Effect.succeed([chatgptAddress])

      if (host === authHost) return Effect.succeed([authAddress])

      return host === 'kitman.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)
    },
    addressGuard: { allowedDomains: ['127.0.0.1', chatgptAddress, authAddress] },
    report: () => Effect.void
  })

  const seenAuths: (string | undefined)[] = []
  const seenUrls: string[] = []
  const seenOauthRequests: string[] = []
  let answered = 0
  let stepModelCalls = 0
  let onFirstModelCall: (() => void) | undefined

  const chatgptCert = signedFor({ certPem: authority.certificate, keyPem: authority.key }, chatgptHost)

  const chatgptServices = yield* Layer.build(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1', tls: chatgptCert }))

  const compression = yield* Compression

  yield* Context.get(chatgptServices, HttpServer.HttpServer)
    .serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        seenUrls.push(`${request.method} ${request.url}`)

        if (request.headers.upgrade?.toLowerCase() === 'websocket')
          return HttpServerResponse.text('websockets unsupported', { status: 426 })

        if (/^\/backend-api\/codex\/models(?:\?|$)/u.test(request.url)) return HttpServerResponse.empty({ status: 404 })

        if (/^\/backend-api\/wham\/accounts\/check(?:\?|$)/u.test(request.url))
          return HttpServerResponse.jsonUnsafe({
            accounts: {
              'fake-account': {
                account: {
                  account_id: 'fake-account',
                  account_user_id: 'fake-user',
                  plan_type: 'pro',
                  structure: 'personal',
                  is_deactivated: false,
                  workspace_type: null,
                  workspace_backend_origin: 'https://chatgpt.com',
                  account_routing_override: 'NO_CONSTRAINT'
                }
              }
            },
            account_ordering: ['fake-account']
          })

        if (/^\/backend-api\/wham\/statsig\/bootstrap(?:\?|$)/u.test(request.url))
          return HttpServerResponse.jsonUnsafe({})

        if (/^\/backend-api\/ps\/plugins\/installed(?:\?|$)/u.test(request.url))
          return HttpServerResponse.jsonUnsafe({ plugins: [] })

        if (!/^\/(?:backend-api\/codex|v1)\/responses(?:\?|$)/u.test(request.url))
          return HttpServerResponse.empty({ status: 404 })

        seenAuths.push(request.headers.authorization)

        if (!signIn.accepts(request.headers.authorization))
          return HttpServerResponse.jsonUnsafe(
            { error: { message: 'token expired', code: 'token_expired' } },
            { status: 401 }
          )

        const raw = new Uint8Array(yield* request.arrayBuffer)
        const encoding = request.headers['content-encoding']?.toLowerCase()

        const bodyBytes = encoding === 'zstd' ? yield* compression.zstd.decompress(raw) : raw

        const bodyText = new TextDecoder().decode(bodyBytes)
        const decodedBody = yield* Schema.decodeEffect(Schema.fromJsonString(ResponsesRequest))(bodyText)
        const { input, tools = [] } = decodedBody
        const results = input.filter(({ type }) => type === 'function_call_output')

        // Codex 0.180.0's ChatGPT backend sends declared tools in `input` as an `additional_tools` item.
        const isAgent =
          tools.length > 0 ? offersTool(tools, codexSubmitOutput) : input.some(item => item.type === 'additional_tools')

        if (isAgent) {
          stepModelCalls += 1
          onFirstModelCall?.()
          onFirstModelCall = undefined
        }

        answered += 1

        return HttpServerResponse.text(
          eventsOf(answered, isAgent && results.length === 0 ? codexSubmitOutput : undefined),
          { contentType: 'text/event-stream' }
        )
      }).pipe(Effect.catch(error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 }))))
    )
    .pipe(Effect.provide(chatgptServices))

  const chatgptAddr = Context.get(chatgptServices, HttpServer.HttpServer).address

  if (!('port' in chatgptAddr)) return yield* Effect.die('No chatgpt port')
  yield* onHttpsPort(chatgptAddress, chatgptAddr.port)

  const authCert = signedFor({ certPem: authority.certificate, keyPem: authority.key }, authHost)
  const authServices = yield* Layer.build(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1', tls: authCert }))

  yield* Context.get(authServices, HttpServer.HttpServer)
    .serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        seenOauthRequests.push(`${request.method} ${request.url} ${request.headers['content-type'] ?? ''}`)

        return yield* signIn.answer
      })
    )
    .pipe(Effect.provide(authServices))

  const authAddr = Context.get(authServices, HttpServer.HttpServer).address

  if (!('port' in authAddr)) return yield* Effect.die('No auth port')
  yield* onHttpsPort(authAddress, authAddr.port)

  const engine = Context.get(yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))), Engine)
  const environments = makeCheckEnvironments({ engine, runnerId, noteKey: 'note-key' })
  const session = `kitman-test-${runnerId}`

  yield* Effect.addFinalizer(() =>
    Effect.ignore(runCommand('herdr-core', ['server', 'stop'], { env: { HC_SESSION: session, HC_SOCKET: '' } }))
  )

  const home = `${directory}/home`
  yield* fs.makeDirectory(home, { recursive: true })
  const mounted = yield* harnesses(['codex'])
  const store = mounted.mounts[0]
  const onThisMachine = (program = '') => `${store?.source}${program.slice(store?.target.length)}`

  const waitedAttempts: string[] = []
  const timeline: string[] = []

  const stepEnvs = {
    engine,
    files,
    environments,
    certificate: Effect.succeed(authority.certificate),
    harnesses,
    budget: () => Effect.succeed({ nanoCpus: 2e9, memoryBytes: 2 * 1024 ** 3 }),
    image,
    codexLogin: { directory: loginDir, file: 'auth.json' },
    onCodexLoginWait: (attemptId: string) =>
      Effect.sync(() => {
        waitedAttempts.push(attemptId)
        timeline.push(`waited:${attemptId}`)
      })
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

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const runStep = (name: string) =>
    Effect.gen(function* () {
      const origin = yield* checkedOrigin({ main: {}, feature: {} })
      const stepWorkRoot = `${directory}/work-${name}`

      const work = agentWork(origin, {
        wayIn: 'subscription',
        brief: {
          stepAttemptId: 'ignored',
          harness: 'codex',
          model: 'gpt-5',
          prompt: `Do step ${name}.`,
          outputSchema: { type: 'object' }
        }
      })

      const stepId = `attempt-${name}-${SecureRandom.uuidV4Unsafe().slice(0, 6)}`

      const codexWork = {
        ...work,
        id: stepId,
        ...(work.repoBinding === undefined ? undefined : { repoBinding: { ...work.repoBinding, id: `repo-${name}` } }),
        brief: { ...work.brief, stepAttemptId: stepId }
      }

      const stepCredential = mintStepCredential('secret-of-the-test', {
        stepAttemptId: codexWork.id,
        leaseId: codexWork.lease.leaseId,
        fencingToken: codexWork.lease.fencingToken
      })

      const kitman = fakeStepKitman(() => stepCredential)

      const kitmanPort = yield* Effect.flatMap(
        listening(createSecureServer(signedFor(hostsAuthority, 'kitman.test'), kitman.answer)),
        portOf
      )

      const apiUrl = `https://kitman.test:${kitmanPort}`

      const given = {
        ...codexWork,
        lease: { ...codexWork.lease, leaseOwnerId: runnerId },
        stepCredential
      }

      const policy = agentStepSandboxPolicy(
        given,
        apiUrl,
        {
          workRoot: stepWorkRoot,
          bundleCache: `${directory}/bundles`,
          kitmanConfigDir: `${directory}/config`,
          authStore: `${directory}/config/auth.json`
        },
        'vm'
      )

      const settled = Effect.sync(() => kitman.outputs.length > 0)
      timeline.push(`start:${name}`)

      const outcome = yield* AgentBackend.use(({ execute }) =>
        agentStepExecutor({
          rootDir: stepWorkRoot,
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
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: { OPENAI_API_KEY: runnerKeyMustNotBeUsed, PATH: yield* Config.String('PATH') }
          })
        ),
        Effect.provide(Layer.merge(backendLayer, Compression.layer)),
        Effect.scoped
      )

      timeline.push(`end:${name}`)

      return { outcome, outputs: kitman.outputs, id: codexWork.id }
    })

  return {
    signIn,
    runStep,
    seenAuths,
    seenUrls,
    seenOauthRequests,
    waitedAttempts,
    timeline,
    setOnFirstModelCall: (fn: () => void) => {
      onFirstModelCall = fn
    },
    modelCalls: () => stepModelCalls,
    loginAfter: () => fs.readFileString(loginPath),
    writeLogin: (text: string) => fs.writeFileString(loginPath, text, { mode: 0o600 })
  }
})

realEngineTests(it => {
  it.effect(
    'runs two Codex Steps on one writable ChatGPT login directory strictly in turn across renewal',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const harness = yield* makeCodexLoginHarness
        harness.signIn.expireAccess()

        // Force a second renewal right after the first Step makes its model call so the second Step must renew too.
        harness.setOnFirstModelCall(() => harness.signIn.expireAccess())

        const [first, second] = yield* Effect.all([harness.runStep('one'), harness.runStep('two')], { concurrency: 2 })

        expect(first.outcome).toMatchObject({ status: 'completed' })
        expect(second.outcome).toMatchObject({ status: 'completed' })
        expect(first.outputs).toEqual(['{"output":{"done":true}}'])
        expect(second.outputs).toEqual(['{"output":{"done":true}}'])
        expect(harness.waitedAttempts.length).toBe(1)
        const [waitedId] = harness.waitedAttempts
        const [otherName, waitedName] = waitedId === first.id ? ['two', 'one'] : ['one', 'two']
        const waitedAt = harness.timeline.indexOf(`waited:${waitedId}`)
        const otherEndedAt = harness.timeline.indexOf(`end:${otherName}`)
        const waitedEndedAt = harness.timeline.indexOf(`end:${waitedName}`)
        expect(waitedId === first.id || waitedId === second.id).toBe(true)
        expect(waitedAt).toBeGreaterThanOrEqual(0)
        expect(waitedAt).toBeLessThan(otherEndedAt)
        expect(otherEndedAt).toBeLessThan(waitedEndedAt)
        expect(harness.signIn.renewals).toEqual([
          { presented: 'fake-refresh-0', answer: 'renewed' },
          { presented: 'fake-refresh-1', answer: 'renewed' }
        ])
        expect(harness.seenAuths.every(auth => auth !== `Bearer ${runnerKeyMustNotBeUsed}`)).toBe(true)
        expect(harness.seenUrls.some(url => url.includes('/backend-api/codex/responses'))).toBe(true)
        expect(harness.seenOauthRequests).toEqual([
          'POST /oauth/token application/json',
          'POST /oauth/token application/json'
        ])
        expect(yield* harness.loginAfter()).toContain('fake-refresh-2')
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(BunServices.layer, Compression.layer))),
    { timeout: 900_000 }
  )

  it.effect(
    'puts Codex on hold with login_refused when its ChatGPT refresh token is revoked',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const harness = yield* makeCodexLoginHarness
        const loginFile = yield* harness.loginAfter()
        expect(loginFile).toContain('fake-refresh-0')
        yield* harness.writeLogin(loginFile.replace('fake-refresh-0', 'already-used-refresh-token'))
        harness.signIn.expireAccess()

        const step = yield* harness.runStep('revoked')

        expect(harness.signIn.renewals).toEqual([
          { presented: 'already-used-refresh-token', answer: 'refresh_token_reused' }
        ])
        expect(step.outcome).toMatchObject({
          status: 'failed',
          harnessHold: { reason: 'login_refused' }
        })
        expect('harnessHold' in step.outcome ? step.outcome.harnessHold : undefined).not.toHaveProperty('scope')
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(BunServices.layer, Compression.layer))),
    { timeout: 900_000 }
  )
})

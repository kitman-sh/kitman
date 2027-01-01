import { egressControl } from '@kitman/agent-runtime/egress/control'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { HerdrCore, herdrCoreLayer } from '@kitman/agent-runtime/herdr-core-connection'
import { decodeJsonStringSync, encodeUnknownJsonStringSync } from '@kitman/core/json'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { FetchHttpClient, HttpBody, HttpClient } from 'effect/http'
import type { AgentRunnerSettings, AskedCall, CallAnswer, CallInput } from './agent-runner.test-support'
import { OpenRunnerRpc, runEffect, SandboxHostProbe } from './commands'
import { keptDownloads } from './harnesses.test-support'
import { storedHerdrRunnerCredential } from './herdr-runner-credential'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import { fakeKitman, idleRunnerRpc, srtHost, storeRunnerCredentialAt, withSettings } from './runner-start.test-support'
import { OpenHerdrCore } from './runner-startup'
import { cliTest, withFetch } from './test-support'

const [settingsFile] = process.argv.slice(2)

if (settingsFile === undefined) throw new Error('Usage: <settings file>')

// SAFETY: the test that starts this process wrote it.
const settings = decodeJsonStringSync(await Bun.file(settingsFile).text()) as AgentRunnerSettings

/** Has the test, which outlives this process, answer the call `name` as Kitman. */
const asked =
  <Name extends AskedCall>(name: Name) =>
  (input: CallInput<Name>) =>
    HttpClient.post(`${settings.rpcUrl}/${name}`, { body: HttpBody.text(encodeUnknownJsonStringSync(input)) }).pipe(
      Effect.flatMap(({ json }) => json),
      // SAFETY: the test answers with what its handler of this name returned.
      Effect.map(body => (body as { readonly answer: CallAnswer<Name> }).answer),
      Effect.orDie,
      Effect.provide(FetchHttpClient.layer),
      // Not the Runner's own, which is fake here.
      Effect.provideService(FetchHttpClient.Fetch, globalThis.fetch)
    )

const noFiles = Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 }))

const rpc: RunnerRpcClient = {
  ...idleRunnerRpc,
  claim: input =>
    Effect.tap(asked('claim')(input), ({ workUnit }) => (workUnit ? Effect.void : Effect.sleep('1 second'))),
  heartbeat: asked('heartbeat'),
  release: asked('release'),
  complete: asked('complete'),
  workUnitHolds: asked('workUnitHolds'),
  appendTranscript: asked('appendTranscript'),
  holdConstraints: () => Effect.succeed({ added: [] }),
  createCheckpointFile: () => noFiles,
  createRunFile: () => noFiles
}

/** `kitman runner start` with Environments for its Steps. Started again in the same `home`, it is the same Runner. */
const running = Effect.gen(function* () {
  const { apiUrl, runnerId, session } = settings
  const kept = yield* keptDownloads(settings.downloads)
  const kitman = fakeKitman(withSettings(() => ({ sandbox: 'vm' })))

  const engine = Context.get(
    yield* Layer.build(engineLayer(settings.engineSocket, egressControl(settings.egressSocket))),
    Engine
  )

  if ((yield* storedHerdrRunnerCredential(apiUrl, runnerId)) === undefined) yield* storeRunnerCredentialAt(apiUrl)

  yield* runEffect(['runner', 'start', runnerId, '--api-url', apiUrl]).pipe(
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
    Effect.provideService(OpenHerdrCore, () => Effect.provide(Effect.service(HerdrCore), herdrCoreLayer({ session }))),
    Effect.provideService(OpenRunnerRpc, () => Effect.succeed(rpc))
  )
})

await Effect.runPromise(cliTest(() => running, settings.env))

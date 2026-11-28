import { decodeJsonString, decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { tmpdir } from 'node:os'
import { runCommand, runScript, ScriptError } from './script'

// Unreachable on purpose: the smoke needs no network, and refresh failures are best-effort.
const ApiUrl = 'http://127.0.0.1:9'

const CredentialName = 'code-mode-smoke'

const ResponseTimeout = '180 seconds'

// Never used to sign: nothing in the smoke reaches the API.
const DummyKey = { kty: 'OKP', crv: 'Ed25519', x: 'AA' }

const smokeCode = `async ({ kitman }) => {
  const hits = kitman.search({ query: 'list teams' });
  const described = await kitman.describe.operation({ path: 'teams.list' });
  return { hits: hits.items.map(item => item.path), described: described.operationName };
}`

/** Drives a compiled `kitman mcp` over stdio, with no source checkout, through one Code Mode `execute`. */
const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ directory: tmpdir(), prefix: 'kitman-code-mode-smoke-' })

  const binary =
    process.argv[2] === undefined ? yield* compileHostBinary(path.join(root, 'kitman')) : path.resolve(process.argv[2])

  const home = path.join(root, 'home')
  const cwd = path.join(root, 'work')
  const searchPath = yield* Config.String('PATH')
  yield* fs.makeDirectory(cwd, { recursive: true })
  yield* writeDummyCredential(path.join(home, '.config', 'kitman', 'auth.json'))

  const input = yield* Queue.unbounded<Uint8Array>()
  const pending = new Map<number, Deferred.Deferred<JsonObject, ScriptError>>()
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const server = yield* spawner.spawn(
    ChildProcess.make(binary, ['mcp'], {
      cwd,
      env: { PATH: searchPath, HOME: home, KITMAN_API_URL: ApiUrl, KITMAN_MCP_CREDENTIAL_NAME: CredentialName },
      stdin: Stream.fromQueue(input),
      stderr: 'inherit'
    })
  )

  yield* server.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line =>
      decodeJsonString(line).pipe(
        Effect.flatMap(message => {
          const id = RuntimeType.isJsonObject(message) ? message.id : undefined
          const waiting = RuntimeType.isNumber(id) ? pending.get(id) : undefined

          return waiting === undefined || !RuntimeType.isJsonObject(message)
            ? Effect.void
            : Deferred.succeed(waiting, message)
        }),
        Effect.catch(() => Console.error(`ignored non-JSON line from kitman mcp: ${line}`))
      )
    ),
    Effect.andThen(
      Effect.forEach(pending.values(), waiting =>
        Deferred.fail(waiting, new ScriptError({ message: 'kitman mcp exited before answering' }))
      )
    ),
    Effect.forkScoped
  )

  let nextId = 0

  const send = (message: JsonObject) =>
    Queue.offer(input, new TextEncoder().encode(`${encodeJsonStringSync(message)}\n`))

  const request = Effect.fnUntraced(function* (method: string, params: JsonObject) {
    const id = ++nextId
    const response = yield* Deferred.make<JsonObject, ScriptError>()
    pending.set(id, response)
    yield* send({ jsonrpc: '2.0', id, method, params })

    const message = yield* Deferred.await(response).pipe(
      Effect.timeoutOrElse({
        duration: ResponseTimeout,
        orElse: () => Effect.fail(new ScriptError({ message: `${method} got no answer in ${ResponseTimeout}` }))
      })
    )

    if (message.error !== undefined)
      return yield* new ScriptError({ message: `${method} failed: ${encodeJsonStringSync(message.error)}` })

    return RuntimeType.isJsonObject(message.result) ? message.result : {}
  })

  yield* request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'kitman-code-mode-smoke', version: '1' }
  })
  yield* send({ jsonrpc: '2.0', method: 'notifications/initialized' })

  const listed = yield* request('tools/list', {})
  const tools = Array.isArray(listed.tools) ? listed.tools : []

  if (!tools.some(tool => RuntimeType.isJsonObject(tool) && tool.name === 'execute'))
    return yield* new ScriptError({ message: `tools/list has no execute: ${encodeJsonStringSync(listed)}` })

  const executed = yield* request('tools/call', {
    name: 'execute',
    arguments: { code: smokeCode, reason: 'Code Mode smoke of a compiled kitman binary' }
  })

  const text = encodeJsonStringSync(executed)

  if (executed.isError === true) return yield* new ScriptError({ message: `execute failed: ${text}` })

  const value = resultValue(executed)

  if (!Array.isArray(value?.hits) || !value.hits.includes('teams.list') || value.described !== 'listTeams')
    return yield* new ScriptError({ message: `execute returned no search hits or description: ${text}` })

  yield* Console.log(encodeJsonStringSync({ contract: 'code-mode-smoke.v1', status: 'verified', binary }))
}).pipe(Effect.scoped)

const compileHostBinary = (outfile: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const script = path.join(import.meta.dir, 'compile-kitman.ts')
    const entrypoint = path.join(import.meta.dir, '..', 'apps', 'cli', 'src', 'index.ts')
    yield* runCommand('bun', [
      script,
      entrypoint,
      `bun-${process.platform}-${process.arch}`,
      outfile,
      '--helper-scripts'
    ])

    return outfile
  })

const writeDummyCredential = (authPath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    yield* fs.makeDirectory(path.dirname(authPath), { recursive: true })
    yield* fs.writeFileString(
      authPath,
      encodeJsonStringSync({
        sessions: {},
        agentCredentials: {
          [ApiUrl]: {
            [CredentialName]: {
              agentId: 'agent-code-mode-smoke',
              privateKeyJwk: { ...DummyKey, d: 'AA' },
              publicKeyJwk: DummyKey
            }
          }
        }
      })
    )
  })

/** Code Mode answers with one compact JSON text and no structuredContent. */
function resultValue(result: JsonObject): JsonObject | undefined {
  const [first] = Array.isArray(result.content) ? result.content : []
  const text = RuntimeType.isJsonObject(first) && RuntimeType.isString(first.text) ? first.text : undefined

  const content: JsonValue | undefined =
    text === undefined ? undefined : Option.getOrUndefined(decodeJsonStringOption(text))

  const value = RuntimeType.isJsonObject(content) ? content.result : undefined

  return RuntimeType.isJsonObject(value) ? value : undefined
}

runScript(program)

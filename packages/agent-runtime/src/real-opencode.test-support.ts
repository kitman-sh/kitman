import { encodeJsonStringSync, decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import type { ChildProcessSpawner } from 'effect/process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- asks whether this machine has OpenCode 2.x, at collection
import { execFileSync } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a plain HTTP server stands in for the model's provider
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { runProcess } from './command'
import { harnessAdapter, resolveHarnessLaunch } from './harness-adapters'

/** OpenCode 2.x, where the machine has it, which a test runs on its own store. */
export const realOpenCode2 = (() => {
  try {
    return /\bv?2\./.test(execFileSync('opencode', ['--version'], { encoding: 'utf8', timeout: 30_000 }))
  } catch {
    return false
  }
})()

/** Kitman's step tools over stdio, each call answered by the test's own server. */
const stepToolServer = (url: string) => `
import { createInterface } from 'node:readline'
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const tool = (name, field) => ({ name, description: name, inputSchema: { type: 'object', properties: { [field]: {} } } })
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize')
    return send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'kitman', version: '1' } } })
  if (method === 'tools/list') return send({ id, result: { tools: [tool('ask', 'prompt'), tool('submit_output', 'output')] } })
  if (method !== 'tools/call') return send({ id, result: {} })
  const answer = await fetch('${url}/tool', { method: 'POST', body: JSON.stringify(params) })
  send({ id, result: { content: [{ type: 'text', text: await answer.text() }] } })
})
`

const withBody = (request: IncomingMessage, use: (body: JsonValue) => void) => {
  let text = ''

  request.setEncoding('utf8')
  request.on('data', (chunk: string) => {
    text += chunk
  })
  request.on('end', () => use(Option.getOrElse(decodeJsonStringOption(text), () => null)))
}

const objectsIn = (value: JsonValue | undefined) =>
  Array.isArray(value) ? value.filter(item => RuntimeType.isJsonObject(item)) : []

/**
 * A model that runs `code` in Code Mode once and then ends its turn, and Kitman's step tools beside it, whose calls
 * wait for good unless `answers` has one. `setup` adds to the call's input and to the operator's own config and
 * environment. Nothing leaves the machine.
 */
export const openCodeRunning = (
  code: string,
  answers: Readonly<Record<string, JsonValue>>,
  setup: {
    readonly input?: JsonObject
    readonly config?: JsonObject
    readonly env?: Readonly<Record<string, string>>
  } = {}
) =>
  Effect.gen(function* () {
    const context = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>()
    const offered: string[] = []
    const called: JsonValue[] = []

    const reply = (body: JsonValue, response: ServerResponse) => {
      const request = RuntimeType.isJsonObject(body) ? body : {}

      const tools = objectsIn(request.tools).flatMap(tool =>
        RuntimeType.isJsonObject(tool.function) && RuntimeType.isString(tool.function.name) ? [tool.function.name] : []
      )

      const ran = objectsIn(request.messages).some(message => message.role === 'tool')
      const runs = tools.includes('execute') && !ran
      offered.push(...tools)

      const chunk = (delta: JsonValue, finish: string | null) =>
        `data: ${encodeJsonStringSync({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

      const call = {
        index: 0,
        id: 'call_1',
        type: 'function',
        function: { name: 'execute', arguments: encodeJsonStringSync({ code, ...setup.input }) }
      }

      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(
        chunk(runs ? { role: 'assistant', tool_calls: [call] } : { role: 'assistant', content: 'Done' }, null)
      )
      response.end(`${chunk({}, runs ? 'tool_calls' : 'stop')}data: [DONE]\n\n`)
    }

    const answer = (body: JsonValue, response: ServerResponse) => {
      called.push(body)
      const name = RuntimeType.isJsonObject(body) && RuntimeType.isString(body.name) ? body.name : ''
      const text = answers[name]

      if (text !== undefined) response.end(encodeJsonStringSync(text))
    }

    const server = createServer((request, response) => {
      withBody(request, body => (request.url === '/tool' ? answer : reply)(body, response))
    })

    yield* Effect.acquireRelease(
      Effect.callback<void>(resume => {
        server.listen(0, '127.0.0.1', () => resume(Effect.void))
      }),
      () =>
        Effect.sync(() => {
          server.close()
          server.closeAllConnections()
        })
    )

    const address = server.address()
    const url = `http://127.0.0.1:${RuntimeType.isString(address) || address === null ? 0 : address.port}`

    /** Runs OpenCode in `worktree` with the MCP entry and model a Step's launch gives it, all its files under `home`. */
    const run = (home: string, worktree: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const adapter = harnessAdapter('opencode')

        if (adapter === undefined) return yield* Effect.die('opencode has an adapter row')
        yield* fs.makeDirectory(`${home}/.config/opencode`, { recursive: true })
        yield* fs.writeFileString(`${home}/step-tools.mjs`, stepToolServer(url))
        yield* fs.writeFileString(
          `${home}/.config/opencode/opencode.json`,
          encodeJsonStringSync({
            ...setup.config,
            provider: {
              local: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Local',
                options: { baseURL: `${url}/v1`, apiKey: 'none' },
                models: { m: { name: 'm' } }
              }
            }
          })
        )

        // The launch passes the flags of the interactive command, which `run` takes too.
        const binary = `${home}/opencode-run`
        yield* fs.writeFileString(binary, '#!/bin/sh\nexec opencode run "$@"\n', { mode: 0o755 })

        const launch = resolveHarnessLaunch({
          adapter: { ...adapter, binary },
          mcp: { command: process.execPath, args: [`${home}/step-tools.mjs`], environment: [] },
          model: 'local/m',
          configDir: `${home}/step`,
          home
        })

        return yield* runProcess([launch.binary, ...launch.args, 'Begin'], {
          cwd: worktree,
          env: {
            ...setup.env,
            ...launch.env,
            HOME: home,
            XDG_CONFIG_HOME: `${home}/.config`,
            XDG_DATA_HOME: `${home}/.local/share`,
            XDG_STATE_HOME: `${home}/.local/state`,
            XDG_CACHE_HOME: `${home}/.cache`,
            OPENCODE_DISABLE_MODELS_FETCH: '1',
            OPENCODE_DISABLE_AUTOUPDATE: '1'
          },
          timeout: '60 seconds'
        })
      }).pipe(Effect.provideContext(context))

    return { offered, called, run }
  })

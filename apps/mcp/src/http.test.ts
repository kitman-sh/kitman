import { TestFailure } from '@kitman/core/test-failure'
import { jsonText, mcpResponseJson, toolResultJson } from './test-support'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createKitmanMcpHttpHandler } from './http'

function mcpRequest<MessageType>(message: MessageType) {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json'
    },
    body: jsonText(message)
  })
}

const initializeMessage = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'vitest', version: '1.0.0' }
  }
}

describe('createKitmanMcpHttpHandler', () => {
  it.effect('fails closed without host-provided request authorization', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() => createKitmanMcpHttpHandler()(mcpRequest(initializeMessage)))

      expect(response.status).toBe(401)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          error: { code: 'unauthorized', message: 'MCP HTTP request is not authorized' }
        })
      )
    })
  )

  it.effect('serves MCP requests when the embedding host authorizes the request', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        createKitmanMcpHttpHandler({ authorizeRequest: () => Effect.succeed(true) })(mcpRequest(initializeMessage))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(mcpResponseJson(response)).resolves.toMatchObject({ jsonrpc: '2.0', id: 1 }))
    })
  )

  it.effect('keeps one canonical HTTP lifecycle across execute pause and resume requests', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const handler = createKitmanMcpHttpHandler({
        authorizeRequest: () => Effect.succeed(true),
        dispatchOperation: operationName =>
          Effect.sync(() => {
            calls.push(operationName)

            return { deleted: true }
          })
      })

      expect((yield* Effect.promise(() => handler(mcpRequest(initializeMessage)))).status).toBe(200)

      const pausedResponse = yield* Effect.promise(() =>
        handler(
          mcpRequest({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'execute',
              arguments: { code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })" }
            }
          })
        )
      )

      const paused = yield* Effect.promise(() => mcpResponseJson(pausedResponse))
      const executionId = toolResultJson(paused).executionId

      if (!RuntimeType.isString(executionId))
        return yield* new TestFailure({ message: 'Expected a paused execution id' })

      const resumedResponse = yield* Effect.promise(() =>
        handler(
          mcpRequest({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'resume', arguments: { executionId, action: 'accept' } }
          })
        )
      )

      expect(resumedResponse.status).toBe(200)
      expect(toolResultJson(yield* Effect.promise(() => mcpResponseJson(resumedResponse)))).toMatchObject({
        status: 'completed'
      })
      expect(calls).toEqual(['deprecateMemory'])
    })
  )
})

describe('wait_run over HTTP', () => {
  it.live('keeps a client waiting past its request timeout with progress, then returns once the Run settles', () =>
    Effect.gen(function* () {
      const settlesAt = (yield* Clock.currentTimeMillis) + 1_500

      const handler = createKitmanMcpHttpHandler({
        authorizeRequest: () => Effect.succeed(true),
        waitRun: () =>
          Effect.sleep('200 millis').pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map(now => {
              const status = now >= settlesAt ? 'completed' : 'running'

              return {
                reason: status === 'completed' ? 'completed' : 'timeout',
                run: { id: 'run-1', status },
                questions: []
              }
            })
          )
      })

      const client = new Client({ name: 'vitest', version: '1.0.0' })
      const progress: number[] = []

      yield* Effect.acquireRelease(
        Effect.promise(() =>
          client.connect(
            new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
              fetch: (url, init) => handler(new Request(url, init))
            })
          )
        ),
        () => Effect.promise(() => client.close())
      )

      const result = yield* Effect.promise(() =>
        client.callTool(
          { name: 'wait_run', arguments: { run: 'run-1' } },
          { timeout: 600, resetTimeoutOnProgress: true, onprogress: update => progress.push(update.progress) }
        )
      )

      expect(result.structuredContent).toMatchObject({ reason: 'completed' })
      expect(progress.length).toBeGreaterThanOrEqual(3)
    }).pipe(Effect.scoped)
  )
})

describe('wait_run on a Bun server', () => {
  it.live(
    "keeps a call without progress metadata connected past Bun's idle timeout",
    () =>
      Effect.gen(function* () {
        const settlesAt = (yield* Clock.currentTimeMillis) + 12_000

        const handler = createKitmanMcpHttpHandler({
          authorizeRequest: () => Effect.succeed(true),
          waitRun: () =>
            Effect.sleep('500 millis').pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.map(now => ({
                reason: now >= settlesAt ? 'completed' : 'timeout',
                run: { id: 'run-1', status: now >= settlesAt ? 'completed' : 'running' },
                questions: []
              }))
            )
        })

        const server = yield* Effect.acquireRelease(
          Effect.sync(() => Bun.serve({ development: false, port: 0, fetch: handler })),
          server => Effect.promise(() => server.stop(true))
        )

        const client = new Client({ name: 'vitest', version: '1.0.0' })

        yield* Effect.acquireRelease(
          Effect.promise(() => client.connect(new StreamableHTTPClientTransport(new URL('/mcp', server.url)))),
          () => Effect.promise(() => client.close())
        )

        const result = yield* Effect.promise(() =>
          client.callTool({ name: 'wait_run', arguments: { run: 'run-1' } }, { timeout: 20_000 })
        )

        expect(result.structuredContent).toMatchObject({ reason: 'completed' })
      }).pipe(Effect.scoped),
    { timeout: 30_000 }
  )
})

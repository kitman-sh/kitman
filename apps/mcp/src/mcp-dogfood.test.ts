import { jsonText, mcpResponseJson, toolResultJson } from './test-support'
import * as Effect from 'effect/Effect'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import { TestFailure } from '@kitman/core/test-failure'
import { McpPlatformLive } from './platform'
import { createKitmanMcpHttpHandler } from './http'

type McpJsonObject = { readonly [field: string]: JsonValue }

const initializeMessage = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'kitman-mcp-dogfood', version: '1.0.0' }
  }
}

function request<MessageType>(message: MessageType) {
  return new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json'
    },
    body: jsonText(message)
  })
}

describe('STACK-MCP-001 credential-free MCP boundary evidence', () => {
  it.effect('dogfoods skills, descriptor discovery, public operation calls, pause, resume, and replay', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const handler = createKitmanMcpHttpHandler({
        authorizeRequest: () => Effect.succeed(true),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push(`${operationName}:${jsonText(args)}`)

            if (operationName === 'getTask') return { id: 'task-1', teamId: 'team-1', title: 'MCP dogfood fixture' }

            if (operationName === 'deprecateMemory') return { deleted: true, taskId: 'task-1' }

            return { items: [] }
          })
      })

      yield* Effect.addFinalizer(() => handler.close)
      {
        expect((yield* Effect.promise(() => handler(request(initializeMessage)))).status).toBe(200)
        const tools = yield* jsonCall(handler, 2, 'tools/list', {})

        const toolNames = optionalObjectArray(requiredObject(tools, 'result'), 'tools').map(tool =>
          requiredString(tool, 'name')
        )

        expect(toolNames).toEqual(['execute', 'skills', 'resume', 'wait_run'])

        const skill = yield* jsonCall(handler, 3, 'tools/call', {
          name: 'skills',
          arguments: { name: 'execute' }
        })

        expect(jsonText(skill)).toContain('kitman.search')
        expect(jsonText(skill)).toContain('kitman.docs.search')

        const composed = yield* jsonCall(handler, 4, 'tools/call', {
          name: 'execute',
          arguments: {
            code: `async ({ kitman }) => {
            const task = await kitman.call('getTask', { taskId: 'task-1' });
            const details = await kitman.describe.operation({ path: 'tasks.get' });
            emit(task.data.title);
            return { title: task.data.title, inputType: details.inputTypeScript };
          }`
          }
        })

        expect(toolResultJson(composed)).toMatchObject({
          status: 'completed',
          result: { title: 'MCP dogfood fixture', inputType: expect.any(String) },
          emittedOutput: ['MCP dogfood fixture']
        })

        const paused = yield* jsonCall(handler, 5, 'tools/call', {
          name: 'execute',
          arguments: { code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })" }
        })

        const executionId = requiredString(toolResultJson(paused), 'executionId')

        expect(toolResultJson(paused)).toMatchObject({
          status: 'waiting_for_interaction',
          ttlMs: 15 * 60_000,
          interaction: { operationName: 'deprecateMemory' }
        })

        const resumed = yield* jsonCall(handler, 6, 'tools/call', {
          name: 'resume',
          arguments: { executionId, action: 'accept' }
        })

        const replayed = yield* jsonCall(handler, 7, 'tools/call', {
          name: 'resume',
          arguments: { executionId }
        })

        expect(toolResultJson(resumed)).toMatchObject({ status: 'completed' })
        expect(replayed.result).toEqual(resumed.result)
        expect(calls.filter(call => call.startsWith('deprecateMemory:'))).toHaveLength(1)

        const evidence = {
          contract: 'operational-platform-certification.v1',
          subjectKey: 'STACK-MCP-001',
          status: 'conditional',
          transport: 'streamable-http',
          tools: toolNames,
          lifecycle: ['skills', 'execute', 'pause', 'resume', 'bounded-replay'],
          canonicalOperationCalls: ['getTask', 'deprecateMemory'],
          nonClaims: [
            'credentialed delegated authentication',
            'self-hosted runner',
            'external delivery/provider reconciliation'
          ]
        }

        expect(jsonText(evidence)).not.toMatch(/token|secret|private[_-]?key|password/iu)
      }
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )
})

const jsonCall = Effect.fnUntraced(function* (
  handler: (request: Request) => Promise<Response>,
  id: number,
  method: string,
  params: JsonValue
) {
  const response = yield* Effect.promise(() => handler(request({ jsonrpc: '2.0', id, method, params })))

  if (!response.ok) return yield* new TestFailure({ message: `MCP request failed with ${response.status}` })

  return requiredJsonObject(yield* Effect.promise(() => mcpResponseJson(response)), 'MCP response')
})

function requiredJsonObject<ValueType>(value: ValueType, description: string): McpJsonObject {
  if (!isJsonObject(value)) throw new Error(`Expected ${description} to be an object`)

  return value
}

function isJsonObject<ValueType>(value: ValueType): value is ValueType & McpJsonObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function requiredObject(value: McpJsonObject, field: string): McpJsonObject {
  return requiredJsonObject(value[field], field)
}

function requiredString(value: McpJsonObject, field: string): string {
  const fieldValue = value[field]

  if (!RuntimeType.isString(fieldValue)) throw new Error(`Expected ${field} to be a string`)

  return fieldValue
}

function optionalObjectArray(value: McpJsonObject, field: string): readonly McpJsonObject[] {
  const fieldValue = value[field]

  if (fieldValue === undefined) return []

  if (!Array.isArray(fieldValue)) throw new Error(`Expected ${field} to be an array`)

  return fieldValue.map((item, index) => requiredJsonObject(item, `${field}[${index}]`))
}

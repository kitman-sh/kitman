import * as Effect from 'effect/Effect'
import { registeredToolExecutor, toolResultJson } from './test-support'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, it } from '@effect/vitest'
import { createKitmanMcpServer } from './server'

type McpToolObject = { readonly [field: string]: JsonValue }

describe('delegated MCP Code Mode smoke harness', () => {
  it.effect('executes public operations through Code Mode only', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        teamId: 'team-1',
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return operationName === 'listTasks' ? { items: [] } : { user: { id: 'user-1', email: 'test@example.com' } }
          })
      })

      const tools = registeredTools(server)
      expect(Object.keys(tools)).toEqual(['execute', 'skills', 'resume', 'wait_run'])

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: 'async ({ kitman }) => await kitman.tasks.list({})',
        reason: 'Smoke test Code Mode task listing'
      })

      expect(toolResultJson(result)).toMatchObject({ status: 'completed', result: { ok: true, data: { items: [] } } })
      expect(calls).toEqual([{ operationName: 'listTasks', arguments: { teamId: 'team-1' } }])
    })
  )
})

function registeredTools<ServerType>(server: ServerType) {
  if (!isMcpToolObject(server)) throw new Error('Expected MCP server object')
  const tools = Object.getOwnPropertyDescriptor(server, '_registeredTools')?.value

  if (!isMcpToolObject(tools)) throw new Error('Expected registered MCP tools')

  return tools
}

function isMcpToolObject<ValueType>(value: ValueType): value is ValueType & McpToolObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

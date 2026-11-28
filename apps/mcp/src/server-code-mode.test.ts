import * as Effect from 'effect/Effect'
import { jsonText, registeredToolExecutor, toolResultJson } from './test-support'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, test, it } from '@effect/vitest'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { createCodeModeExecutionStore, type CodeModeExecutionOwner } from './code-mode-lifecycle'
import { createKitmanMcpServer, registerKitmanCodeModeTools } from './server'

describe('Kitman MCP Code Mode registration', () => {
  test('registers only Code Mode tools by default', () => {
    const registrations = captureRegistrations()

    registerKitmanCodeModeTools(registrations.server, {
      adaptJsonSchema: schema => schema,
      executeCapability: () => Effect.sync(() => ({}))
    })

    expect(registrations.names()).toEqual(['execute', 'skills', 'resume', 'wait_run'])
  })

  test('createKitmanMcpServer defaults to compact Code Mode tools', () => {
    const server = createKitmanMcpServer({ executeCapability: () => Effect.sync(() => ({})) })
    const tools = Object.getOwnPropertyDescriptor(server, '_registeredTools')?.value

    expect(RuntimeType.isObject(tools) && tools !== null ? Object.keys(tools) : []).toEqual([
      'execute',
      'skills',
      'resume',
      'wait_run'
    ])
  })

  it.effect('uses canonical reject and idempotent replay for shared lifecycle state', () =>
    Effect.gen(function* () {
      const owner: CodeModeExecutionOwner = {
        sessionId: 'session-1',
        actorDigest: 'actor-1',
        delegatedToolIdentity: 'test'
      }

      const store = createCodeModeExecutionStore<CallToolResult>()

      const server = createKitmanMcpServer({
        executionStore: store,
        executionOwner: owner,
        dispatchOperation: () => Effect.sync(() => ({ deleted: true }))
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })"
      })

      const executionId = executionIdFrom(paused)
      const rejected = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'reject' })
      const replayed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'reject' })
      const conflicting = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'cancel' })

      expect(toolResultJson(rejected)).toMatchObject({
        status: 'completed',
        result: { ok: false, error: { code: 'execution_rejected' } }
      })
      expect(replayed).toEqual(rejected)
      expect(toolResultJson(conflicting)).toMatchObject({ status: 'idempotency_conflict' })
    })
  )

  it.effect('enforces execution ownership across servers sharing hosted lifecycle state', () =>
    Effect.gen(function* () {
      const store = createCodeModeExecutionStore<CallToolResult>()
      const owner: CodeModeExecutionOwner = { sessionId: 'session-1', actorDigest: 'actor-1' }
      const otherOwner: CodeModeExecutionOwner = { sessionId: 'session-2', actorDigest: 'actor-2' }

      const createServer = (executionOwner: CodeModeExecutionOwner) =>
        createKitmanMcpServer({
          executionStore: store,
          executionOwner,
          dispatchOperation: () => Effect.sync(() => ({ deleted: true }))
        })

      const first = createServer(owner)
      const second = createServer(otherOwner)

      const paused = yield* registeredToolExecutor(
        first,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })"
      })

      const executionId = executionIdFrom(paused)
      const forbidden = yield* registeredToolExecutor(second, 'resume')({ executionId, action: 'accept' })

      expect(toolResultJson(forbidden)).toMatchObject({
        status: 'execution_forbidden',
        executionId
      })
      expect(jsonText(forbidden)).not.toContain('deprecateMemory')
    })
  )

  it.effect("fills a missing workspaceId with the session's Workspace, and passes an explicit one through", () =>
    Effect.gen(function* () {
      const calls: (readonly [string, unknown])[] = []

      const server = createKitmanMcpServer({
        workspaceId: 'ws-1',
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push([operationName, args])

            return { id: 'task-1', key: 'KIT-1' }
          })
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: `async ({ kitman }) => {
          await kitman.teamTasks.get({ taskIdOrKey: 'KIT-1' })
          await kitman.teamTasks.get({ workspaceId: 'ws-9', taskIdOrKey: 'KIT-1' })
          await kitman.taskThread.listEntries({ taskId: 'KIT-1' })
        }`
      })

      expect(result).not.toMatchObject({ isError: true })
      expect(calls).toEqual([
        ['getTeamTask', { workspaceId: 'ws-1', taskIdOrKey: 'KIT-1' }],
        ['getTeamTask', { workspaceId: 'ws-9', taskIdOrKey: 'KIT-1' }],
        ['listTaskThreadEntries', { taskId: 'KIT-1' }]
      ])
    })
  )

  it.effect("shows listed Tasks by key, without their ids or the session's Workspace, unless full is asked", () =>
    Effect.gen(function* () {
      const team = { id: 'team-1', key: 'KIT', name: 'Kitman' }

      const listed = {
        items: [
          { id: 'task-1', key: 'KIT-1', workspaceId: 'ws-1', team, title: 'One' },
          { id: 'task-2', key: 'KIT-2', workspaceId: 'ws-2', team, title: 'Two' }
        ]
      }

      const server = createKitmanMcpServer({ workspaceId: 'ws-1', dispatchOperation: () => Effect.succeed(listed) })
      const code = "async ({ kitman }) => await kitman.teamTasks.list({ teamId: 'team-1' })"

      const slim = toolResultJson(yield* registeredToolExecutor(server, 'execute')({ code }))
      const full = toolResultJson(yield* registeredToolExecutor(server, 'execute')({ code, full: true }))

      expect(slim.result).toEqual({
        ok: true,
        data: {
          items: [
            { key: 'KIT-1', team, title: 'One' },
            { key: 'KIT-2', workspaceId: 'ws-2', team, title: 'Two' }
          ]
        }
      })
      expect(full.result).toEqual({ ok: true, data: listed })
    })
  )

  it.effect('resumes the sole durably approved execution without requiring its id', () =>
    Effect.gen(function* () {
      const owner: CodeModeExecutionOwner = {
        sessionId: 'session-1',
        actorDigest: 'session-actor',
        approvalActorDigest: 'human-1'
      }

      const store = createCodeModeExecutionStore<CallToolResult>()
      let approvedExecutionId: string | undefined
      const calls: unknown[] = []

      const server = createKitmanMcpServer({
        executionStore: store,
        executionOwner: owner,
        dispatchOperation: (_operationName, args) =>
          Effect.sync(() => {
            calls.push(args)

            return { deleted: true }
          }),
        resolveExecutionDecision: ({ executionId }) =>
          Effect.sync(() => (executionId === approvedExecutionId ? 'accept' : undefined))
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })"
      })

      approvedExecutionId = executionIdFrom(paused)

      const resumed = yield* registeredToolExecutor(server, 'resume')({})

      expect(toolResultJson(resumed)).toMatchObject({ status: 'completed' })
      expect(calls).toEqual([{ memoryId: 'memory-1' }])
    })
  )
})

function executionIdFrom(result: CallToolResult) {
  const executionId = toolResultJson(result).executionId

  if (!RuntimeType.isString(executionId)) throw new Error('Expected execution id')

  return executionId
}

function captureRegistrations() {
  const registrations: string[] = []

  return {
    server: {
      registerTool: (name: string) => {
        registrations.push(name)
      }
    },
    names: () => registrations
  }
}

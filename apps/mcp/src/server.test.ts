import * as Effect from 'effect/Effect'
import { jsonText, registeredToolExecutor, toolResultExecutionId, toolResultJson } from './test-support'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, test, it } from '@effect/vitest'
import { decodeJsonString } from '@kitman/core/json'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { McpPlatformLive } from './platform'
import {
  createConverseMcpServer,
  createKitmanMcpServer,
  createStepMcpServer,
  registerKitmanCodeModeTools,
  type ToolRegistrar
} from './server'

describe('Kitman MCP Code Mode server', () => {
  test('registers only Code Mode tools', () => {
    const registrations = captureRegistrations()

    registerKitmanCodeModeTools(registrations.server, {
      adaptJsonSchema: schema => schema,
      dispatchOperation: () => Effect.sync(() => ({}))
    })

    expect(registrations.names()).toEqual(['execute', 'skills', 'resume', 'wait_run'])
  })

  test('createKitmanMcpServer exposes only Code Mode tools', () => {
    const server = createKitmanMcpServer({
      executeCapability: () => Effect.sync(() => ({})),
      dispatchOperation: () => Effect.sync(() => ({}))
    })

    expect(registeredToolNames(server)).toEqual(['execute', 'skills', 'resume', 'wait_run'])
  })

  test('gives a converse session Code Mode and submit_output, on its converse credential', () => {
    const server = createConverseMcpServer({ apiUrl: 'https://kitman.test', converseCredential: 'credential' })

    expect(registeredToolNames(server)).toEqual(['execute', 'skills', 'resume', 'wait_run', 'submit_output'])
  })

  test('gives a tool-less Step agent its brief and its Output, and nothing else', () => {
    const server = createStepMcpServer({
      apiUrl: 'https://kitman.test',
      stepCredential: 'credential',
      outputOnly: true
    })

    expect(registeredToolNames(server)).toEqual(['step_brief', 'submit_output'])
  })

  test('gives a Step agent its StepAttempt tools and no Code Mode, so it acts on no credential but its own', () => {
    const server = createStepMcpServer({
      apiUrl: 'https://kitman.test',
      stepCredential: 'credential',
      fileRoots: ['/workspace']
    })

    expect(registeredToolNames(server)).toEqual([
      'step_brief',
      'submit_output',
      'session_update',
      'ask',
      'reply_to_question',
      'withdraw_question',
      'skills',
      'search_run_files',
      'test_failures',
      'vision_record',
      'check_output',
      'run_file',
      'attach_file'
    ])
  })

  it.effect('Code Mode execute accepts function-body snippets with descriptor helpers', () =>
    Effect.gen(function* () {
      const registrations = captureRegistrations()
      registerKitmanCodeModeTools(registrations.server, {
        adaptJsonSchema: schema => schema,
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* Effect.promise(() =>
        registrations.handler('execute')({
          code: "const ops = kitman.search({ query: 'task' }); return ops.items.map((operation) => operation.name);"
        })
      )

      expect(result).not.toMatchObject({ isError: true })
      expect(jsonText(result)).toContain('listTeamTasks')
    })
  )

  it.effect('Code Mode defaults teamId from a single cwd Git remote RepoBinding match', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot
      const calls: Array<{ operationName?: string; capability?: string; arguments: unknown }> = []

      yield* writeGitOrigin(root, 'git@gitlab.com:acme/acme.git')

      const server = createKitmanMcpServer({
        cwd: root,
        executeCapability: (capability, args) =>
          Effect.sync(() => {
            calls.push({ capability, arguments: args })

            if (capability === 'kitman_resolve_team_context') {
              return {
                workspaceId: 'ws-2',
                preferredTeamId: 'team-1',
                resolutionSource: 'repo_binding',
                warnings: [],
                candidates: [{ id: 'team-1', name: 'Platform' }]
              }
            }

            return { items: [] }
          }),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { items: [] }
          })
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: 'async ({ kitman }) => await kitman.tasks.list({})',
        reason: 'List current Team Tasks from Code Mode'
      })

      expect(result).not.toMatchObject({ isError: true })
      expect(calls.find(call => call.capability === 'kitman_resolve_team_context')?.arguments).toMatchObject({
        repoIdentity: {
          host: 'gitlab.com',
          owner: 'acme',
          name: 'acme',
          normalizedUrl: 'https://gitlab.com/acme/acme.git'
        }
      })
      expect(calls.findLast(call => call.operationName === 'listTasks')?.arguments).toMatchObject({
        teamId: 'team-1'
      })
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect("Code Mode defaults workspaceId from the cwd's resolved Team context when none is configured", () =>
    Effect.gen(function* () {
      const root = yield* tempRoot
      const resolutions: unknown[] = []
      const dispatched: unknown[] = []

      yield* writeGitOrigin(root, 'git@gitlab.com:acme/acme.git')

      const server = createKitmanMcpServer({
        cwd: root,
        executeCapability: (_capability, args) =>
          Effect.sync(() => {
            resolutions.push(args)

            return { workspaceId: 'ws-2', preferredTeamId: 'team-1', warnings: [], candidates: [] }
          }),
        dispatchOperation: (_operationName, args) => Effect.sync(() => (dispatched.push(args), {}))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.teamTasks.list({ teamId: 'team-1' })"
      })

      expect(result).not.toMatchObject({ isError: true })
      expect(dispatched).toEqual([{ workspaceId: 'ws-2', teamId: 'team-1' }])
      expect(resolutions).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('Code Mode passes configured workspace and sanitized repo identity to Team context resolution', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot
      const calls: Array<{ capability: string; arguments: unknown }> = []

      yield* writeGitOrigin(root, 'https://token@example.com@gitlab.com/acme/kitman/platform.git')

      const server = createKitmanMcpServer({
        workspaceId: 'ws-2',
        teamId: 'team-1',
        cwd: root,
        executeCapability: (capability, args) =>
          Effect.sync(() => {
            calls.push({ capability, arguments: args })

            return { workspaceId: 'ws-2', candidates: [], warnings: [] }
          }),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: 'async ({ kitman }) => await kitman.context.resolveTeam({})',
        reason: 'Resolve current Team context'
      })

      expect(result).not.toMatchObject({ isError: true })
      expect(calls).toEqual([
        {
          capability: 'kitman_resolve_team_context',
          arguments: {
            workspaceId: 'ws-2',
            teamId: 'team-1',
            repoIdentity: {
              host: 'gitlab.com',
              owner: 'acme/kitman',
              name: 'platform',
              normalizedUrl: 'https://gitlab.com/acme/kitman/platform.git'
            }
          }
        }
      ])
      expect(jsonText(calls)).not.toContain('token')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('Code Mode asks the client to prompt and persist when cwd RepoBinding resolution is ambiguous', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot

      yield* writeGitOrigin(root, 'git@gitlab.com:acme/acme.git')

      const server = createKitmanMcpServer({
        cwd: root,
        executeCapability: capability =>
          Effect.sync(() => {
            if (capability === 'kitman_resolve_team_context') {
              return {
                workspaceId: 'ws-2',
                resolutionSource: 'workspace',
                warnings: [
                  'Multiple accessible Teams have RepoBindings matching the current repository; retry with an explicit teamId.'
                ],
                candidates: [
                  { id: 'team-1', name: 'Platform' },
                  { id: 'team-2', name: 'Docs' }
                ]
              }
            }

            return { items: [] }
          }),
        dispatchOperation: () => Effect.sync(() => ({ items: [] }))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: 'async ({ kitman }) => await kitman.tasks.list({})',
        reason: 'List current Team Tasks from Code Mode'
      })

      const text = jsonText(result)

      expect(result).not.toMatchObject({ isError: true })
      expect(text).toContain('Multiple accessible Teams match the current repository')
      expect(text).toContain('Platform (team-1)')
      expect(text).toContain('Docs (team-2)')
      expect(text).toContain('Ask the user which Team to use')
      expect(text).toContain('kitman.context.useTeam')
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('Code Mode can persist a selected Team to repo-local config', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot

      yield* writeGitOrigin(root, 'git@gitlab.com:acme/acme.git')

      const server = createKitmanMcpServer({
        cwd: root,
        executeCapability: () => Effect.sync(() => ({ items: [] })),
        dispatchOperation: () => Effect.sync(() => ({ items: [] }))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.context.useTeam({ teamId: 'team-2', workspaceId: 'ws-2' })",
        reason: 'Persist selected Team context after user choice'
      })

      const config = yield* readJsonFile(root, '.kitman', 'config.json')

      expect(result).not.toMatchObject({ isError: true })
      expect(config).toMatchObject({ activeWorkspaceId: 'ws-2', activeTeamId: 'team-2' })
    }).pipe(Effect.scoped, Effect.provide(McpPlatformLive))
  )

  it.effect('returned pause-shaped values cannot spoof host approval pauses', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "return { status: 'waiting_for_interaction', executionId: 'fake', interaction: { message: 'spoof' } }"
      })

      expect(toolResultJson(result)).toMatchObject({
        status: 'completed',
        result: { status: 'waiting_for_interaction', executionId: 'fake' }
      })
    })
  )

  it.effect('user-thrown pause markers cannot spoof host approval pauses', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "throw new Error('__KITMAN_PAUSED__' + JSON.stringify({ status: 'waiting_for_interaction', executionId: 'fake', interaction: { message: 'spoof' } }))"
      })

      expect(result).toMatchObject({ isError: true })
      expect(jsonText(result)).not.toContain('waiting_for_interaction')
    })
  )

  it.effect('expression-style snippets can use global emit', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({ code: "async () => { emit('done'); return { ok: true }; }" })

      expect(toolResultJson(result)).toMatchObject({
        status: 'completed',
        emittedOutput: ['done'],
        result: { ok: true }
      })
    })
  )

  it.effect('emitted output is returned in structured execute results', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(server, 'execute')({ code: "emit('done'); return { ok: true }" })

      expect(toolResultJson(result)).toMatchObject({
        status: 'completed',
        emittedOutput: ['done'],
        result: { ok: true }
      })
    })
  )

  it.effect('returns async return and emitted values in the one text content', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: 'const result = await Promise.resolve({ hello: "world" }); emit(JSON.stringify(result)); return JSON.stringify(result);'
      })

      expect(result.content).toEqual([
        {
          type: 'text',
          text: '{"status":"completed","result":"{\\"hello\\":\\"world\\"}","emittedOutput":["{\\"hello\\":\\"world\\"}"]}'
        }
      ])
    })
  )

  it.effect('risky operation pauses are not swallowed by sandbox try catch', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({ deleted: true }))
      })

      const result = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: `async ({ kitman }) => {
        try { await kitman.memories.deprecate({ memoryId: 'memory-1' }); } catch { return { swallowed: true }; }
        return { completed: true };
      }`,
        reason: 'Delete with user catch block'
      })

      expect(toolResultJson(result)).toMatchObject({
        status: 'waiting_for_interaction',
        interaction: { operationName: 'deprecateMemory' }
      })
      expect(jsonText(result)).not.toContain('swallowed')
    })
  )

  it.effect('resume fails safely instead of duplicating side effects when pre-approval arguments diverge', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            if (operationName === 'recordSessionUpdate') return { id: 'update-1', sessionId: 'session-1' }

            if (operationName === 'deprecateMemory') return { deleted: true, taskId: 'task-1' }

            return {}
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: `async ({ kitman }) => {
        let update;
        try {
          update = await kitman.sessions.recordUpdate({ sessionId: 'session-1', input: { kind: 'finding', content: String(Date.now()) } });
        } catch {
          update = { ok: true, data: { id: 'swallowed' } };
        }
        const deleted = await kitman.memories.deprecate({ memoryId: 'memory-1' });
        return { deleted: deleted.data.deleted, updateId: update.data.id };
      }`,
        reason: 'Record update then delete'
      })

      const executionId = toolResultExecutionId(paused)

      expect(calls).toEqual([
        {
          operationName: 'recordSessionUpdate',
          arguments: { sessionId: 'session-1', input: { kind: 'finding', content: expect.any(String) } }
        }
      ])

      const resumed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })

      expect(toolResultJson(resumed)).toMatchObject({
        status: 'completed',
        result: { ok: false, error: { message: expect.stringContaining('Code Mode replay diverged') } }
      })
      expect(calls).toEqual([
        {
          operationName: 'recordSessionUpdate',
          arguments: { sessionId: 'session-1', input: { kind: 'finding', content: expect.any(String) } }
        }
      ])
    })
  )

  it.effect('resume replays the original execution after the approved operation', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            if (operationName === 'deprecateMemory') return { deleted: true, taskId: 'task-1' }

            if (operationName === 'recordSessionUpdate') return { id: 'update-1', sessionId: 'session-1' }

            return {}
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: `async ({ kitman }) => {
        const deleted = await kitman.memories.deprecate({ memoryId: 'memory-1' });
        const update = await kitman.sessions.recordUpdate({ sessionId: 'session-1', input: { kind: 'finding', content: 'Deleted task.' } });
        return { deleted: deleted.data.deleted, updateId: update.data.id };
      }`,
        reason: 'Delete and record update'
      })

      const executionId = toolResultExecutionId(paused)

      expect(calls).toEqual([])

      const resumed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })

      expect(toolResultJson(resumed)).toMatchObject({
        status: 'completed',
        result: { deleted: true, updateId: 'update-1' }
      })
      expect(calls).toEqual([
        { operationName: 'deprecateMemory', arguments: { memoryId: 'memory-1' } },
        {
          operationName: 'recordSessionUpdate',
          arguments: { sessionId: 'session-1', input: { kind: 'finding', content: 'Deleted task.' } }
        }
      ])
    })
  )

  it.effect('does not let an explicit MCP resume override a durable rejection', () =>
    Effect.gen(function* () {
      const calls: string[] = []

      const server = createKitmanMcpServer({
        dispatchOperation: operationName =>
          Effect.sync(() => {
            calls.push(operationName)

            return { deleted: true }
          }),
        resolveExecutionDecision: () => Effect.sync(() => 'reject' as const)
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })"
      })

      const executionId = toolResultExecutionId(paused)

      const resumed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })

      expect(toolResultJson(resumed)).toMatchObject({
        status: 'idempotency_conflict',
        executionId,
        error: { code: 'IDEMPOTENCY_CONFLICT' }
      })
      expect(calls).toEqual([])
    })
  )

  it.effect('risky operation approval and dispatch use prepared args', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { deleted: true, memoryId: 'memory-1' }
          }),
        prepareOperationInput: (operationName, args) =>
          Effect.succeed(operationName === 'unassignTeamTask' ? { workspaceId: 'ws-default', ...args } : args)
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.teamTasks.unassign({ taskId: 'task-1' })",
        reason: 'Unassign a Task through Code Mode'
      })

      const executionId = toolResultExecutionId(paused)

      expect(toolResultJson(paused)).toMatchObject({
        status: 'waiting_for_interaction',
        interaction: { operationName: 'unassignTeamTask', args: { workspaceId: 'ws-default', taskId: 'task-1' } }
      })

      const resumed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })

      expect(toolResultJson(resumed)).toMatchObject({ status: 'completed' })
      expect(calls).toEqual([
        { operationName: 'unassignTeamTask', arguments: { workspaceId: 'ws-default', taskId: 'task-1' } }
      ])
    })
  )

  it.effect('one approval does not authorize repeated identical risky calls', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { deleted: true, taskId: 'task-1' }
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: `async ({ kitman }) => {
        await kitman.memories.deprecate({ memoryId: 'memory-1' });
        return await kitman.memories.deprecate({ memoryId: 'memory-1' });
      }`,
        reason: 'Delete twice'
      })

      const executionId = toolResultExecutionId(paused)

      const resumed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })

      expect(toolResultJson(resumed)).toMatchObject({
        status: 'waiting_for_interaction',
        interaction: { operationName: 'deprecateMemory' }
      })
      expect(calls).toEqual([{ operationName: 'deprecateMemory', arguments: { memoryId: 'memory-1' } }])
    })
  )

  it.effect('risky operations pause and resume through the stored operation', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { deleted: true, taskId: 'task-1' }
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })",
        reason: 'Delete a Task through Code Mode'
      })

      const executionId = toolResultExecutionId(paused)

      expect(toolResultJson(paused)).toMatchObject({
        status: 'waiting_for_interaction',
        interaction: { operationName: 'deprecateMemory' }
      })
      expect(RuntimeType.kindOf(executionId)).toBe('string')
      expect(calls).toEqual([])

      const resumed = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })
      const retried = yield* registeredToolExecutor(server, 'resume')({ executionId })

      expect(toolResultJson(resumed)).toMatchObject({
        status: 'completed',
        result: { ok: true, data: { deleted: true, taskId: 'task-1' } }
      })
      expect(retried).toEqual(resumed)
      expect(calls).toEqual([{ operationName: 'deprecateMemory', arguments: { memoryId: 'memory-1' } }])
    })
  )

  it.effect('missing resume action does not accept an active paused execution', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { deleted: true }
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })",
        reason: 'Delete a Task through Code Mode'
      })

      const executionId = toolResultExecutionId(paused)

      const missing = yield* registeredToolExecutor(server, 'resume')({ executionId })

      expect(missing).toMatchObject({ isError: true })
      expect(calls).toEqual([])

      const accepted = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'accept' })
      expect(toolResultJson(accepted)).toMatchObject({ status: 'completed' })
      expect(calls).toEqual([{ operationName: 'deprecateMemory', arguments: { memoryId: 'memory-1' } }])
    })
  )

  it.effect('invalid resume action does not consume the paused execution', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { deleted: true }
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })",
        reason: 'Delete a Task through Code Mode'
      })

      const executionId = toolResultExecutionId(paused)

      const invalid = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'approve' })

      expect(invalid).toMatchObject({ isError: true })

      const declined = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'decline' })
      expect(toolResultJson(declined)).toMatchObject({
        status: 'completed',
        result: { ok: false, error: { code: 'execution_declined' } }
      })
      expect(calls).toEqual([])
    })
  )

  it.effect('resume decline settles a paused execution without dispatching it', () =>
    Effect.gen(function* () {
      const calls: Array<{ operationName: string; arguments: unknown }> = []

      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: (operationName, args) =>
          Effect.sync(() => {
            calls.push({ operationName, arguments: args })

            return { deleted: true }
          })
      })

      const paused = yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.memories.deprecate({ memoryId: 'memory-1' })",
        reason: 'Delete a Task through Code Mode'
      })

      const executionId = toolResultExecutionId(paused)

      const declined = yield* registeredToolExecutor(server, 'resume')({ executionId, action: 'decline' })

      expect(toolResultJson(declined)).toMatchObject({
        status: 'completed',
        result: { ok: false, error: { code: 'execution_declined' } }
      })
      expect(calls).toEqual([])
    })
  )

  it.effect('resume returns a structured unavailable status for unknown executions', () =>
    Effect.gen(function* () {
      const server = createKitmanMcpServer({
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () => Effect.sync(() => ({}))
      })

      const result = yield* registeredToolExecutor(server, 'resume')({ executionId: 'exec-missing' })

      expect(toolResultJson(result)).toMatchObject({
        status: 'execution_not_found',
        executionId: 'exec-missing',
        recovery: 're_execute'
      })
    })
  )

  it.effect('reports Teams used by Code Mode inputs and structured results for lazy live subscriptions', () =>
    Effect.gen(function* () {
      const teamAccesses: string[] = []

      const server = createKitmanMcpServer({
        onTeamAccess: teamId =>
          Effect.sync(() => {
            teamAccesses.push(teamId)
          }),
        executeCapability: () => Effect.sync(() => ({})),
        dispatchOperation: () =>
          Effect.sync(() => ({
            items: [
              { id: 'task-1', teamId: 'team-1' },
              { id: 'task-2', teamId: 'team-2' },
              { id: 'task-3', teamId: 'team-1' }
            ]
          }))
      })

      yield* registeredToolExecutor(
        server,
        'execute'
      )({
        code: "async ({ kitman }) => await kitman.tasks.list({ teamId: 'team-3' })",
        reason: 'List Tasks and subscribe touched Teams'
      })

      expect(teamAccesses).toEqual(['team-3', 'team-1', 'team-2'])
    })
  )
})

function captureRegistrations() {
  type RegisterTool = ToolRegistrar['registerTool']

  type CapturedRegistration = {
    readonly options: Parameters<RegisterTool>[1]
    readonly handler: Parameters<RegisterTool>[2]
  }

  const registrations = new Map<string, CapturedRegistration>()

  const server: ToolRegistrar = {
    registerTool: (name, options, handler) => {
      registrations.set(name, { options, handler })
    }
  }

  return {
    server,
    names: () => [...registrations.keys()],
    handler: (name: string) => {
      const registration = registrations.get(name)

      if (!registration) throw new Error(`Tool not registered: ${name}`)

      return registration.handler
    }
  }
}

function registeredToolNames<ServerType>(server: ServerType) {
  if (!RuntimeType.isObject(server) || server === null) throw new Error('Expected MCP server object')
  const tools = Object.getOwnPropertyDescriptor(server, '_registeredTools')?.value

  if (!RuntimeType.isObject(tools) || tools === null) throw new Error('Expected registered MCP tools')

  return Object.keys(tools)
}

const tempRoot = FileSystem.FileSystem.pipe(
  Effect.flatMap(fs => fs.makeTempDirectoryScoped({ prefix: 'kitman-mcp-cwd-' }))
)

const writeGitOrigin = Effect.fnUntraced(function* (root: string, url: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  yield* fs.makeDirectory(path.join(root, '.git'), { recursive: true })
  yield* fs.writeFileString(path.join(root, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`)
})

const readJsonFile = Effect.fnUntraced(function* (...segments: readonly string[]) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return yield* decodeJsonString(yield* fs.readFileString(path.join(...segments)))
})

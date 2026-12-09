import { McpPlatformLive } from './platform'
import { TestFailure } from '@kitman/core/test-failure'
import * as Effect from 'effect/Effect'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, test, it } from '@effect/vitest'
import { createCodeModeExecutor } from './code-mode-executor'
import { createCodeModeHost } from './code-mode-host'
import { dispatchSdkOperation } from './sdk-operation-dispatcher'
import {
  executeDescriptionOperationPaths,
  executeOperationLines,
  registerCodeModeTools,
  type CodeModeToolRegistrar
} from './code-mode'
import { jsonText, toolResultJson } from './test-support'
import { KitmanClient } from '@kitman-sh/sdk'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import { publicOperationDescriptors } from '@kitman-sh/sdk/operations'
import { scopeTasksText } from '@kitman/core/scope-tasks.generated'

type CodeModeOperationArguments = {
  readonly [field: string]: JsonValue
}

type SampleNullable = 'null' | 'value'

/** A value of every declared field, so each type check the host makes is exercised. */
function sampleObject(schema: JsonObject, nullable: SampleNullable): JsonObject {
  const properties = schema.properties

  if (!RuntimeType.isJsonObject(properties)) return {}

  return Object.fromEntries(Object.entries(properties).map(([key, child]) => [key, sampleValue(child, nullable)]))
}

function sampleValue(schema: JsonValue, nullable: SampleNullable): JsonValue {
  if (!RuntimeType.isJsonObject(schema)) return 'sample'

  if (Array.isArray(schema.anyOf)) return sampleValue(schema.anyOf[0] ?? null, nullable)

  if (Array.isArray(schema.type) && nullable === 'null') return null
  const type = Array.isArray(schema.type) ? schema.type.find(candidate => candidate !== 'null') : schema.type

  if (Array.isArray(schema.enum)) return schema.enum[0] ?? null

  switch (type) {
    case 'object':
      return sampleObject(schema, nullable)
    case 'array':
      return [sampleValue(schema.items ?? null, nullable)]
    case 'number':
      return RuntimeType.isNumber(schema.maximum) ? Math.min(1.5, schema.maximum) : 1.5
    case 'integer':
      return 1
    case 'boolean':
      return true
    default:
      return 'sample'
  }
}

describe('Code Mode MCP primitives', () => {
  it.effect('keeps sandbox search compact and loads full OpenAPI contracts lazily', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        dispatchOperation: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      const result = yield* host.execute({
        code: `const match = kitman.search({ query: 'list tasks', limit: 1 }).items[0];
        const details = await kitman.describe.operation({ path: 'tasks.list' });
        const full = await kitman.describe.operation({ path: 'tasks.list', full: true });
        return { searchHasSchema: 'inputSchema' in match, inputType: details.inputSchema.properties.teamId.type, outputType: full.outputSchema.type };`
      })

      expect(result.value).toEqual({ searchHasSchema: false, inputType: 'string', outputType: 'object' })
      expect(result.metadata.operations).toEqual([])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('gives every search item and catalog entry a path and input shape that describe accepts', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        dispatchOperation: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      const result = yield* host.execute({
        code: `const match = kitman.search({ query: 'answer run question', limit: 1 }).items[0];
        const fromSearch = await kitman.describe.operation({ path: match.path });
        const undescribable = [];
        for (const operation of operations) {
          const described = await kitman.describe.operation({ path: operation.path });
          if (described.name !== operation.name || typeof operation.inputTypeScript !== 'string') undescribable.push(operation.name);
        }
        return { path: match.path, inputTypeScript: match.inputTypeScript, described: fromSearch.name, undescribable };`
      })

      expect(result.value).toEqual({
        path: 'runs.answer',
        inputTypeScript: '{ runId: string; input: { value: string; question?: string; idempotencyKey: string } }',
        described: 'answerRun',
        undescribable: []
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('describes an operation by its namespacePath array', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        dispatchOperation: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      const result = yield* host.execute({
        code: `const described = await kitman.describe.operation({ path: ['runs', 'answer'] });
        return described.name;`
      })

      expect(result.value).toBe('answerRun')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('names the accepted arguments when describe gets none it knows', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        dispatchOperation: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      const result = yield* host.execute({
        code: `return await kitman.describe.operation({ operation: 'answerRun' });`
      })

      expect(result.value).toMatchObject({
        error: {
          code: 'operation_not_found',
          message: expect.stringContaining("path: 'runs.answer'")
        }
      })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect("searches and reads Kitman's docs without dispatching an operation", () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        dispatchOperation: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      const result = yield* host.execute({
        code: `const found = await kitman.docs.search({ query: 'override an agent harness for a team', limit: 3 });
        const section = await kitman.docs.read({ path: found.items[0].path });
        return { top: found.items[0], count: found.items.length, title: section.title, hasExample: section.text.includes("extends: 'reviewer'") };`
      })

      expect(result.value).toMatchObject({
        top: {
          title: 'Loop Operations Guide › Agents and effort',
          path: 'loop-operations#agents-and-effort',
          link: 'https://kitman.sh/knowledge/docs/loop-operations#agents-and-effort',
          excerpt: expect.any(String)
        },
        count: 3,
        title: 'Loop Operations Guide › Agents and effort',
        hasExample: true
      })
      expect(result.metadata.operations).toEqual([])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('describes an operation without its output schema unless asked for it', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        dispatchOperation: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      const result = yield* host.execute({
        code: `const brief = await kitman.describe.operation({ path: 'runs.listStepAttempts' });
        const full = await kitman.describe.operation({ path: 'runs.listStepAttempts', full: true });
        return { brief, briefFits: JSON.stringify(brief).length < 10000, full };`
      })

      const listStepAttempts = publicOperationDescriptors.find(
        operation => operation.namespacePath.join('.') === 'runs.listStepAttempts'
      )

      expect(result.value).toMatchObject({
        briefFits: true,
        brief: {
          path: 'runs.listStepAttempts',
          summary: expect.any(String),
          inputSchema: { type: 'object' },
          inputTypeScript: expect.any(String),
          outputTypeScript: expect.any(String),
          omitted: { outputSchema: expect.stringContaining('full: true') }
        },
        full: { outputSchema: listStepAttempts?.outputSchema }
      })
      expect(result.value).not.toHaveProperty('brief.outputSchema')
      expect(result.value).not.toHaveProperty('full.omitted')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  test('keeps the operation catalog aligned with public SDK methods', () => {
    const clientMethods = Object.getOwnPropertyNames(KitmanClient.prototype)
      .filter(name => name !== 'constructor' && name !== 'run')
      .sort()

    expect(publicOperationDescriptors.map(operation => operation.name).sort()).toEqual(clientMethods)
  })

  test('offers Kit installs and the Kit chain, and none of the old Kit model', () => {
    const names = publicOperationDescriptors.map(operation => operation.name)

    expect(names).toEqual(
      expect.arrayContaining([
        'listKits',
        'deployKit',
        'listKitInstalls',
        'addKitInstall',
        'getKitChain',
        'getKitSetup'
      ])
    )
    expect(
      names.filter(name =>
        [
          'listTeamKits',
          'searchKits',
          'listKitMarketplaceCatalog',
          'getKitMarketplaceDetail',
          'previewKitMarketplaceLifecycle',
          'applyKitMarketplaceLifecyclePreview',
          'installKitMarketplaceKit',
          'activateKitMarketplaceKit',
          'updateKitMarketplaceKit',
          'getKitMarketplaceReadiness',
          'previewKitMarketplaceSyncImpact',
          'createKit',
          'updateKit',
          'deleteKit',
          'installKit',
          'attachKit',
          'detachKit',
          'listWorkspacePolicyKits',
          'createWorkspacePolicyKit',
          'updateWorkspacePolicyKit',
          'deleteWorkspacePolicyKit',
          'optOutTeamPolicyKit',
          'removeTeamPolicyKitOptOut',
          'previewWorkspacePolicyKitBackfill',
          'applyWorkspacePolicyKitBackfill',
          'getWorkspacePolicyKitBackfill',
          'cancelWorkspacePolicyKitBackfill'
        ].includes(name)
      )
    ).toEqual([])
  })

  it.effect('executes sandbox code with operations but without host credentials or raw env by default', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: "async ({ operations, env, credential }) => ({ taskOps: operations.filter((operation) => operation.name.includes('task')).length, envType: typeof env, credentialType: typeof credential })",
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual({ taskOps: expect.any(Number), envType: 'undefined', credentialType: 'undefined' })
      expect(result.metadata.codeHash).toMatch(/^[a-f0-9]{64}$/)
      expect(result.metadata.backend).toBe('secure-exec')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('exposes ops as a descriptor alias for documented search snippets', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: "return { sameCatalog: ops.length === operations.length, hasTaskOperation: ops.some((operation) => operation.name === 'listTasks') };",
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual({ sameCatalog: true, hasTaskOperation: true })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('passes ops to function-expression snippets without exposing host credentials', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: 'async ({ ops, env }) => ({ operationCount: ops.length, envType: typeof env })',
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual({ operationCount: publicOperationDescriptors.length, envType: 'undefined' })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('accepts ordinary Code Mode function bodies for agent tool calls', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: "const taskOps = kitman.searchOperations({ query: 'task' }); return { taskOps: taskOps.length, envType: typeof env };",
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual({ taskOps: expect.any(Number), envType: 'undefined' })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('sandbox descriptor helper tokenizes natural-language queries', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: "return kitman.searchOperations({ query: 'record session update' }).map((operation) => operation.name);",
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toContain('recordSessionUpdate')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('sandbox descriptor helper matches words, not the middle of other words', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: "return ['move task into project', 'set task project'].map((query) => kitman.searchOperations({ query })[0].name);",
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual(['planTeamTask', 'planTeamTask'])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('sandbox descriptor helper returns relevant results for broad workflow queries', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: "return kitman.searchOperations({ query: 'task context session update list in_progress' }).map((operation) => operation.name);",
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual(expect.arrayContaining(['recordSessionUpdate', 'listTasks', 'createContextPack']))
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('function-body snippets can declare local context variables', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: 'const context = { ok: true }; return context;',
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual({ ok: true })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('accepts expression Code Mode inputs as constant results', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const result = yield* executor.execute({
        code: '{ ok: true }',
        operations: publicOperationDescriptors,
        dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(result.value).toEqual({ ok: true })
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.live('runs every execution in a fresh guest, which keeps nothing from the one before', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor()

      const run = (code: string) =>
        executor.execute({
          code,
          operations: publicOperationDescriptors,
          dispatch: () => Effect.die(new TestFailure({ message: 'should not dispatch' }))
        })

      expect((yield* run('globalThis.leaked = 1; return typeof leaked;')).value).toBe('number')
      expect((yield* run('return typeof leaked;')).value).toBe('undefined')
      expect((yield* run('process.exit(0)')).value).toBeUndefined()
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('sandbox code cannot use direct network access beyond the host bridge', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor({ timeoutMs: 1000 })

      expect(
        (yield* Effect.flip(
          executor.execute({
            code: "async () => fetch('https://example.com')",
            operations: publicOperationDescriptors,
            dispatch: () => Effect.sync(() => ({}))
          })
        )).message
      ).toContain('Code Mode code threw')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('tells the agent what its code threw', () =>
    Effect.gen(function* () {
      const executor = createCodeModeExecutor({ timeoutMs: 1000 })

      const failed = yield* Effect.flip(
        executor.execute({
          code: "throw new TypeError('no such Task')",
          operations: publicOperationDescriptors,
          dispatch: () => Effect.sync(() => ({}))
        })
      )

      expect(failed.message).toBe('Code Mode code threw TypeError: no such Task')
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('host proxy dispatches kitman namespace calls through authenticated capability execution', () =>
    Effect.gen(function* () {
      const calls: Array<{ capability: string; arguments: CodeModeOperationArguments }> = []

      const host = createCodeModeHost({
        executeCapability: (capability, args) =>
          Effect.sync(() => {
            calls.push({ capability, arguments: args })

            return { items: [{ id: 'task-1', title: 'MCP refactor', teamId: 'team-1' }] }
          })
      })

      const result = yield* host.execute({
        code: "async ({ kitman }) => (await kitman.tasks.list({ teamId: 'team-1' })).data.items.map((task) => task.title)",
        reason: 'Search Tasks from Code Mode'
      })

      expect(result.value).toEqual(['MCP refactor'])
      expect(calls).toEqual([{ capability: 'listTasks', arguments: { teamId: 'team-1' } }])
      expect(result.metadata.operations).toEqual([
        {
          operationName: 'listTasks',
          status: 'ok',
          durationMs: expect.any(Number),
          resourceIds: expect.arrayContaining(['id:task-1', 'teamId:team-1'])
        }
      ])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  describe('operation result envelope', () => {
    const envelopeHost = () =>
      createCodeModeHost({
        executeCapability: capability =>
          capability === 'getTask'
            ? Effect.fail(new TestFailure({ message: 'Task not found' }))
            : Effect.succeed({ items: [{ id: 'task-1', title: 'MCP refactor' }] })
      })

    for (const [name, read] of [
      ['items', 'result.items'],
      ['id', 'result.id'],
      ['title', 'result["title"]']
    ] as const)
      it.effect(`explains a read of ${name} on an operation result`, () =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(
            envelopeHost().execute({
              code: `async ({ kitman }) => { const result = await kitman.tasks.list({ teamId: 'team-1' }); return ${read} }`
            })
          )

          expect(failure.message).toContain(
            `TypeError: operation results are { ok, data } or { ok, error }; read result.data.${name}`
          )
        }).pipe(Effect.provide(McpPlatformLive))
      )

    it.effect('explains a wrong read on a result from kitman.call too', () =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(
          envelopeHost().execute({
            code: "async ({ kitman }) => (await kitman.call('listTasks', { teamId: 'team-1' })).items"
          })
        )

        expect(failure.message).toContain('read result.data.items')
      }).pipe(Effect.provide(McpPlatformLive))
    )

    it.effect('reads ok, data and error, and returns, emits, logs and passes on an envelope as before', () =>
      Effect.gen(function* () {
        const calls: Array<{ capability: string; arguments: CodeModeOperationArguments }> = []

        const host = createCodeModeHost({
          executeCapability: (capability, args) =>
            Effect.gen(function* () {
              calls.push({ capability, arguments: args })

              if (capability === 'getTask') return yield* new TestFailure({ message: 'Task not found' })

              return { items: [{ id: 'task-1', title: 'MCP refactor' }] }
            })
        })

        const result = yield* host.execute({
          code: `async ({ kitman }) => {
          const listed = await kitman.tasks.list({ teamId: 'team-1' });
          const missing = await kitman.tasks.get({ taskId: 'task-9' });
          const awaited = await Promise.resolve(listed);
          emit(listed);
          console.log(listed);
          await kitman.tasks.list({ teamId: listed.data.items[0].id });
          return {
            ok: listed.ok,
            title: awaited.data.items[0].title,
            missing: { ok: missing.ok, data: missing.data, code: missing.error.code },
            has: 'items' in listed,
            spread: { ...listed },
            listed
          };
        }`
        })

        const listed = { ok: true, data: { items: [{ id: 'task-1', title: 'MCP refactor' }] } }

        expect(result.value).toEqual({
          ok: true,
          title: 'MCP refactor',
          missing: { ok: false, code: 'TestFailure' },
          has: false,
          spread: listed,
          listed
        })
        expect(result.output).toEqual([listed])
        expect(result.logs.map(log => JSON.parse(log))).toEqual([listed])
        expect(calls.at(-1)).toEqual({
          capability: 'listTasks',
          arguments: { teamId: 'task-1' }
        })
      }).pipe(Effect.provide(McpPlatformLive))
    )

    it.effect('unwraps an envelope passed on as an argument as before', () =>
      Effect.gen(function* () {
        const calls: CodeModeOperationArguments[] = []

        const host = createCodeModeHost({
          executeCapability: (_capability, args) =>
            Effect.sync(() => {
              calls.push(args)

              return { limit: 5 }
            })
        })

        yield* host.execute({
          code: `async ({ kitman }) => {
          const page = await kitman.tasks.list({ teamId: 'team-1' });
          await kitman.tasks.list({ teamId: 'team-1', options: page });
        }`
        })

        expect(calls.at(-1)).toEqual({ teamId: 'team-1', options: { limit: 5 } })
      }).pipe(Effect.provide(McpPlatformLive))
    )
  })

  it.effect('host proxy dispatches workspace update operations', () =>
    Effect.gen(function* () {
      const calls: Array<{ capability: string; arguments: CodeModeOperationArguments }> = []

      const host = createCodeModeHost({
        executeCapability: (capability, args) =>
          Effect.gen(function* () {
            calls.push({ capability, arguments: args })

            if (capability === 'updateWorkspace') return { id: 'ws_1', name: 'Kitman', slug: 'kitman' }

            return yield* new TestFailure({ message: `unexpected capability ${capability}` })
          })
      })

      const result = yield* host.execute({
        code: `async ({ kitman }) => {
        const workspace = await kitman.workspaces.update({ workspaceId: 'ws_1', input: { name: 'Kitman' } });
        return { slug: workspace.data.slug };
      }`,
        reason: 'Rename publisher workspace'
      })

      expect(result.value).toEqual({ slug: 'kitman' })
      expect(calls).toEqual([
        { capability: 'updateWorkspace', arguments: { workspaceId: 'ws_1', input: { name: 'Kitman' } } }
      ])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('host proxy dispatches canonical Run namespace primitives', () =>
    Effect.gen(function* () {
      const calls: Array<{ capability: string; arguments: CodeModeOperationArguments }> = []

      const host = createCodeModeHost({
        executeCapability: (capability, args) =>
          Effect.gen(function* () {
            calls.push({ capability, arguments: args })

            if (capability === 'listStepAttempts') return { items: [] }

            return yield* new TestFailure({ message: `unexpected capability ${capability}` })
          })
      })

      const result = yield* host.execute({
        code: `async ({ kitman }) => {
        const attempts = await kitman.runs.listStepAttempts({ runId: 'run-1' });
        return { attemptCount: attempts.data.items.length };
      }`,
        reason: 'Inspect Run and Runner StepAttempt state from Code Mode'
      })

      expect(result.value).toEqual({
        attemptCount: 0
      })
      expect(calls).toEqual([
        {
          capability: 'listStepAttempts',
          arguments: { runId: 'run-1' }
        }
      ])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('host proxy takes the runs.stop idempotency key as a string', () =>
    Effect.gen(function* () {
      const calls: Array<{ capability: string; arguments: CodeModeOperationArguments }> = []

      const host = createCodeModeHost({
        executeCapability: (capability, args) =>
          Effect.sync(() => {
            calls.push({ capability, arguments: args })

            return { status: 'accepted' }
          })
      })

      yield* host.execute({
        code: `async ({ kitman }) => {
        await kitman.runs.stop({ runId: 'run-1', idempotencyKey: 'stop-1' });
      }`,
        reason: 'Stop a Run from Code Mode'
      })

      expect(calls).toEqual([
        {
          capability: 'stopRun',
          arguments: { runId: 'run-1', idempotencyKey: 'stop-1' }
        }
      ])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('verifications.approve approves a check under the name it gives', () =>
    Effect.gen(function* () {
      const requests: Array<{ method: string; url: string; body: string }> = []

      const fetchImpl = Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)

          return request.text().then(body => {
            requests.push({ method: request.method, url: request.url, body })

            return Response.json({ name: 'deploy', command: 'bun run deploy', approvedBy: 'user-1' })
          })
        },
        { preconnect: () => {} }
      )

      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

      const host = createCodeModeHost({
        executeCapability: (capability, args) => dispatchSdkOperation(client, capability, args)
      })

      const result = yield* host.execute({
        code: `async ({ kitman }) => {
        const approved = await kitman.verifications.approve({
          workspaceId: 'ws_1',
          repoBindingId: 'binding-1',
          check: { name: 'deploy', command: 'bun run deploy' }
        });
        return approved.data.name;
      }`,
        reason: 'Approve a named check from Code Mode'
      })

      expect(result.value).toBe('deploy')
      expect(requests).toEqual([
        {
          method: 'PUT',
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings/binding-1/verifications/deploy',
          body: '{"command":"bun run deploy"}'
        }
      ])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect("runs.readFile reads a Run File's text, such as a failed check's log, without a download link", () =>
    Effect.gen(function* () {
      const requests: string[] = []
      const logLine = 'bun run test:ci-job | Exited with code 1'

      const fetchImpl = Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => {
          requests.push(new Request(input, init).url)

          return Promise.resolve(
            Response.json({
              file: {
                id: 'file-1',
                runId: 'run-1',
                step: 'verify',
                madeBy: 'program',
                name: 'head-test.log',
                kind: 'text',
                contentType: 'text/x-log',
                byteSize: 9_000,
                sha256: 'a'.repeat(64),
                status: 'available',
                createdAt: '2026-11-27T00:00:00.000Z'
              },
              offset: 5_000,
              end: 9_000,
              text: logLine
            })
          )
        },
        { preconnect: () => {} }
      )

      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

      const host = createCodeModeHost({
        executeCapability: (capability, args) => dispatchSdkOperation(client, capability, args)
      })

      const result = yield* host.execute({
        code: `async ({ kitman }) => {
        const read = await kitman.runs.readFile({ runId: 'run-1', fileId: 'file-1', options: { offset: 5000, length: 4000 } });
        return read.ok ? read.data.text : read.error;
      }`,
        reason: "Read a failed check's log"
      })

      expect(result.value).toBe(logLine)
      expect(requests).toEqual(['https://api.kitman.test/v1/runs/run-1/files/file-1/text?length=4000&offset=5000'])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('host proxy starts and shows a Run in no Team', () =>
    Effect.gen(function* () {
      const calls: string[] = []
      const run = { id: 'run-1', workspaceId: 'ws_1', loopId: 'triage', status: 'running' }

      const host = createCodeModeHost({
        executeCapability: capability =>
          Effect.sync(() => {
            calls.push(capability)

            return capability === 'startRun' ? { run, inferred: { trackerKeys: [] } } : { run, steps: [] }
          })
      })

      const result = yield* host.execute({
        code: `async ({ kitman }) => {
        const started = await kitman.runs.start({ input: { workspaceId: 'ws_1', loop: 'triage', words: 'sort the inbox', context: {} } });
        const shown = await kitman.runs.show({ runId: started.data.run.id });
        return { teamId: shown.data.run.teamId ?? null, status: shown.data.run.status };
      }`,
        reason: 'Start a Workspace Loop outside any Team'
      })

      expect(result.value).toEqual({ teamId: null, status: 'running' })
      expect(calls).toEqual(['startRun', 'showRun'])
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('host proxy rejects unknown operations before dispatch', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      expect((yield* Effect.flip(host.dispatch('kitman_unknown_operation', {}))).message).toContain(
        'Unknown Kitman Code Mode operation kitman_unknown_operation'
      )
    })
  )

  it.effect('host proxy rejects unknown operation input fields before dispatch', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      expect((yield* Effect.flip(host.dispatch('getTask', { taskId: 'task-1', token: 'nope' }))).message).toContain(
        'getTask input contains unknown field token'
      )
    })
  )

  it.effect('names the fields an object takes when it is given one it does not', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })
      const answer = { value: 'Build again', questionId: 'q-1', idempotencyKey: 'k' }

      expect((yield* Effect.flip(host.dispatch('answerRun', { runId: 'run-1', input: answer }))).message).toBe(
        'answerRun input.input contains unknown field questionId. It takes: value, question, idempotencyKey.'
      )
    })
  )

  it.effect('host proxy rejects a parameter of the wrong type before dispatch', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })
      const team = { workspaceId: 'w', teamId: 't' }

      expect(
        (yield* Effect.flip(host.dispatch('listLatestTaskRuns', { workspaceId: 'w', taskIds: 'a,b' }))).message
      ).toContain('listLatestTaskRuns input.taskIds must be an array')
      expect(
        (yield* Effect.flip(host.dispatch('listLatestTaskRuns', { workspaceId: 'w', taskIds: [1] }))).message
      ).toContain('listLatestTaskRuns input.taskIds.0 must be a string')
      expect(
        (yield* Effect.flip(host.dispatch('listForgeRepositories', { workspaceId: 'w', connectionId: 'c', page: '2' })))
          .message
      ).toContain('listForgeRepositories input.page must be a number')
      expect((yield* Effect.flip(host.dispatch('setTeamTriage', { ...team, enabled: 'yes' }))).message).toContain(
        'setTeamTriage input.enabled must be a boolean'
      )
      yield* host.dispatch('listLatestTaskRuns', { workspaceId: 'w', taskIds: ['a', 'b'] })
      yield* host.dispatch('setTeamTriage', { ...team, enabled: false })
    })
  )

  it.effect('host proxy refuses an integer parameter given a string or a fraction', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const edit = (expectedRevision: string | number) =>
        host.dispatch('editTeamTask', {
          workspaceId: 'w',
          taskId: 't',
          input: { description: 'Mine', expectedRevision }
        })

      for (const refused of ['3', 2.5]) {
        expect((yield* Effect.flip(edit(refused))).message).toContain(
          'editTeamTask input.input.expectedRevision must be an integer'
        )
      }

      yield* edit(3)
    })
  )

  it.effect('host proxy refuses a value that fits none of the forms a parameter takes, before any approval', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const settings = (verificationConcurrency: string | number) =>
        host.dispatch('updateRunnerSettings', { runnerId: 'r', input: { verificationConcurrency } })

      expect((yield* Effect.flip(settings(1.5))).message).toContain(
        'updateRunnerSettings input.input.verificationConcurrency must be a string, or must be an integer'
      )
      expect((yield* Effect.flip(settings('many'))).message).toContain(
        'updateRunnerSettings input.input.verificationConcurrency must be one of: auto, or must be an integer'
      )

      yield* settings('auto')
      yield* settings(40)
    })
  )

  it.effect('host proxy refuses a Runner setting below its minimum before any approval', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const settings = (input: { readonly [setting: string]: number | string }) =>
        host.dispatch('updateRunnerSettings', { runnerId: 'r', input })

      expect((yield* Effect.flip(settings({ concurrency: 0 }))).message).toContain(
        'updateRunnerSettings input.input.concurrency must be at least 1.'
      )
      expect((yield* Effect.flip(settings({ concurrency: -1 }))).message).toContain('must be at least 1')
      expect((yield* Effect.flip(settings({ verificationConcurrency: 0 }))).message).toContain('must be at least 1')
      expect((yield* Effect.flip(settings({ verificationConcurrency: -1 }))).message).toContain('must be at least 1')

      yield* settings({ concurrency: 40, verificationConcurrency: 'auto' })
      yield* settings({ concurrency: 1, verificationConcurrency: 1 })
    })
  )

  it.effect('host proxy takes a Runner Priority of normal or background, and refuses another before any approval', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const settings = (priority: string) =>
        host.dispatch('updateRunnerSettings', { runnerId: 'r', input: { priority } })

      expect((yield* Effect.flip(settings('idle'))).message).toContain(
        'updateRunnerSettings input.input.priority must be one of: normal, background.'
      )

      yield* settings('background')
      yield* settings('normal')
    })
  )

  it.effect('host proxy refuses a misspelled field where leaving one out clears state', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      expect(
        (yield* Effect.flip(
          host.dispatch('planTeamTask', { workspaceId: 'w', taskId: 't', input: { projectID: 'p' } })
        )).message
      ).toContain('planTeamTask input.input contains unknown field projectID')
      expect(
        (yield* Effect.flip(
          host.dispatch('setMilestoneMapping', { workspaceId: 'w', teamId: 't', mapping: { Started: 's' } })
        )).message
      ).toContain('unknown field Started')

      yield* host.dispatch('planTeamTask', { workspaceId: 'w', taskId: 't', input: { projectId: 'p' } })
      yield* host.dispatch('planTeamTask', { workspaceId: 'w', taskId: 't', input: {} })
    })
  )

  it.effect('host proxy refuses a Runner setting above the largest whole number it can represent', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const settings = (input: { readonly [setting: string]: number }) =>
        host.dispatch('updateRunnerSettings', { runnerId: 'r', input })

      expect((yield* Effect.flip(settings({ concurrency: 2 ** 53 }))).message).toContain('must be at most')
      expect((yield* Effect.flip(settings({ verificationConcurrency: 2 ** 53 }))).message).toContain('must be at most')
    })
  )

  it.effect('host proxy refuses an object or list that fits none of the forms a parameter takes', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const settings = (verificationConcurrency: JsonValue) =>
        host.dispatch('updateRunnerSettings', { runnerId: 'r', input: { verificationConcurrency } })

      const commands = (input: JsonValue) => host.dispatch('listRunnerControlCommands', { runnerId: 'r', input })

      expect((yield* Effect.flip(settings({ value: 4 }))).message).toContain('verificationConcurrency must be')
      expect((yield* Effect.flip(settings([4]))).message).toContain('verificationConcurrency must be')
      expect((yield* Effect.flip(commands({ runId: 'run', taskId: 'task' }))).message).toContain('unknown field')
      expect((yield* Effect.flip(commands({ runId: 'run', stepkey: 'build' }))).message).toContain(
        'unknown field stepkey'
      )

      yield* commands({ runId: 'run', stepKey: 'build' })
      yield* commands({ taskId: 'task' })
    })
  )

  it.effect('host proxy takes the other fields a form of a parameter allows', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      yield* host.dispatch('batchTeamTasks', {
        workspaceId: 'w',
        input: { taskIds: ['t'], command: { kind: 'changeState', stateId: 's', metadata: { from: 'triage' } } }
      })
    })
  )

  it.effect('host proxy takes null or its own type for a nullable parameter, and nothing else', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      const retain = (days: string | number | null) =>
        host.dispatch('setTranscriptRetention', { workspaceId: 'w', input: { days } })

      const move = (team: string | number | null) =>
        host.dispatch('moveMemory', { workspaceId: 'w', memoryId: 'm', input: { team } })

      const retype = (outcome: string | number | null) =>
        host.dispatch('updateTaskType', { workspaceId: 'w', typeId: 't', input: { outcome } })

      const mint = (input: JsonValue) => host.dispatch('mintPairingCode', { workspaceId: 'w', input })

      yield* retain(null)
      yield* retain(30)
      yield* move(null)
      yield* move('team-1')
      yield* retype(null)
      yield* retype('bug')
      yield* mint(null)
      yield* mint({})

      for (const refused of ['30', 1.5]) {
        expect((yield* Effect.flip(retain(refused))).message).toContain(
          'setTranscriptRetention input.input.days must be an integer or null'
        )
      }

      expect((yield* Effect.flip(move(7))).message).toContain('moveMemory input.input.team must be a string or null')
      expect((yield* Effect.flip(retype(7))).message).toContain(
        'updateTaskType input.input.outcome must be a string or null'
      )
      expect((yield* Effect.flip(retype('nope'))).message).toContain(
        'updateTaskType input.input.outcome must be one of: feature'
      )
      expect((yield* Effect.flip(mint('code'))).message).toContain(
        'mintPairingCode input.input must be an object or null'
      )
      expect((yield* Effect.flip(mint({ token: 'nope' }))).message).toContain(
        'mintPairingCode input.input contains unknown field token'
      )
    })
  )

  it.effect('host proxy refuses no valid input to any operation', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

      for (const operation of publicOperationDescriptors) {
        for (const nullable of ['null', 'value'] as const) {
          yield* host.dispatch(operation.name, sampleObject(operation.inputSchema, nullable))
        }
      }
    })
  )

  it.effect(
    'host proxy requires expectedRevision with a Task description or Acceptance Criteria, and only with them',
    () =>
      Effect.gen(function* () {
        const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })

        const edit = (input: Record<string, string | number | readonly string[]>) =>
          host.dispatch('editTeamTask', { workspaceId: 'w', taskId: 't', input })

        expect((yield* Effect.flip(edit({ description: 'Mine' }))).message).toContain(
          'editTeamTask input.input is missing field expectedRevision, required with description'
        )
        expect((yield* Effect.flip(edit({ acceptanceCriteria: ['It ships'] }))).message).toContain(
          'editTeamTask input.input is missing field expectedRevision, required with acceptanceCriteria'
        )
        yield* edit({ title: 'Ship it' })
        yield* edit({ description: 'Mine', expectedRevision: 2 })
        yield* edit({ acceptanceCriteria: ['It ships'], expectedRevision: 2 })
      })
  )

  it.effect("host proxy passes on a Task's Promise and Out of scope list", () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.sync(() => ({})) })
      const scope = { promise: 'It ships.', outOfScope: ['PDF'] }

      yield* host.dispatch('createTeamTask', { workspaceId: 'w', input: { teamId: 't', title: 'Ship it', ...scope } })
      yield* host.dispatch('editTeamTask', { workspaceId: 'w', taskId: 't', input: scope })

      expect(
        (yield* Effect.flip(
          host.dispatch('editTeamTask', { workspaceId: 'w', taskId: 't', input: { outOfScope: 'PDF' } })
        )).message
      ).toContain('outOfScope')
    })
  )

  it.effect('host proxy rejects invalid ContextPack modes with allowed values', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({
        executeCapability: () => Effect.fail(new TestFailure({ message: 'should not dispatch' }))
      })

      expect(
        (yield* Effect.flip(host.dispatch('createContextPack', { taskId: 'task-1', input: { mode: 'focused' } })))
          .message
      ).toContain(
        'createContextPack input.input.mode must be one of: planning, implementation, debugging, review, handoff.'
      )
    })
  )

  it.effect('host proxy rejects outputs that do not match the operation envelope', () =>
    Effect.gen(function* () {
      const host = createCodeModeHost({ executeCapability: () => Effect.succeed('not an object') })

      expect((yield* Effect.flip(host.dispatch('getTask', { taskId: 'task-1' }))).message).toContain(
        'getTask output did not match the public operation envelope'
      )
    })
  )

  describe('execute tool result', () => {
    const nested = 'n'.repeat(5_000)

    it.effect('cuts a long nested string unless the call asks for full output', () =>
      Effect.gen(function* () {
        const tools = registeredCodeModeTools()
        const code = `async () => ({ body: '${nested}', items: ['${nested}'] })`

        const cut = toolResultJson(yield* tools.call('execute', { code }))
        const marker = '…[cut 3000 characters; return this field on its own or call execute with full: true]'

        expect(cut).toEqual({
          status: 'completed',
          result: { body: `${'n'.repeat(2_000)}${marker}`, items: [`${'n'.repeat(2_000)}${marker}`] }
        })
        expect(toolResultJson(yield* tools.call('execute', { code, full: true }))).toEqual({
          status: 'completed',
          result: { body: nested, items: [nested] }
        })
      })
    )

    it.effect('shows a refusal its guide whole, however the code returns it', () =>
      Effect.gen(function* () {
        const tools = registeredCodeModeTools({
          dispatchOperation: () =>
            Effect.fail(
              new KitmanClientError({
                operation: 'createTeamTask',
                message: 'Kitman createTeamTask failed with 422: `promise` is missing.',
                status: 422,
                code: 'TaskScopeMissing',
                details: { teamId: 't', missing: ['promise'], guide: scopeTasksText }
              })
            )
        })

        const create = "await kitman.teamTasks.create({ workspaceId: 'w', input: { teamId: 't', title: 'Ship it' } })"
        const message = `Kitman createTeamTask failed with 422: \`promise\` is missing.\n\n${scopeTasksText}`
        const error = { code: 'KitmanClientError', message }

        for (const [code, result] of [
          [`return ${create}`, { ok: false, error }],
          [`return (${create}).error`, error],
          [`return (${create}).error.message`, message],
          [`return [(${create}).error.message]`, [message]],
          [`return { refused: (${create}).error.message }`, { refused: message }]
        ] as const)
          expect(toolResultJson(yield* tools.call('execute', { code }))).toMatchObject({ result })

        expect(toolResultJson(yield* tools.call('execute', { code: `emit((${create}).error.message)` }))).toMatchObject(
          { emittedOutput: [message] }
        )
      })
    )

    it.effect('gives no other refusal a guide, and cuts its long text as any other', () =>
      Effect.gen(function* () {
        const tools = registeredCodeModeTools({
          dispatchOperation: () =>
            Effect.fail(
              new KitmanClientError({
                operation: 'createTeamTask',
                message: 'Refused.',
                status: 422,
                code: 'TitleTooLong',
                details: { guide: scopeTasksText }
              })
            )
        })

        const create = "kitman.teamTasks.create({ workspaceId: 'w', input: { teamId: 't', title: 'Ship it' } })"

        expect(toolResultJson(yield* tools.call('execute', { code: `return (await ${create}).error` }))).toMatchObject({
          result: { code: 'KitmanClientError', message: 'Refused.' }
        })

        const lookalike = `return { code: 'KitmanClientError', message: '${nested}' }`

        expect(toolResultJson(yield* tools.call('execute', { code: lookalike }))).toMatchObject({
          result: { message: expect.stringContaining('…[cut 3000 characters') }
        })
      })
    )

    it.effect('returns a long string returned on its own whole', () =>
      Effect.gen(function* () {
        const tools = registeredCodeModeTools()

        expect(toolResultJson(yield* tools.call('execute', { code: `async () => '${nested}'` }))).toEqual({
          status: 'completed',
          result: nested
        })
      })
    )

    it.effect('sends one text copy without metadata, keeping emitted output and logs only when present', () =>
      Effect.gen(function* () {
        const tools = registeredCodeModeTools({
          dispatchOperation: () =>
            Effect.succeed({ items: [{ id: 'task-1', title: 'MCP refactor', teamId: 'team-1' }] })
        })

        const quiet = yield* tools.call('execute', {
          code: "async ({ kitman }) => (await kitman.tasks.list({ teamId: 'team-1' })).data.items.length"
        })

        expect(quiet.structuredContent).toBeUndefined()
        expect(quiet.content).toHaveLength(1)
        expect(quiet.content[0]?.type).toBe('text')
        expect(toolResultJson(quiet)).toEqual({ status: 'completed', result: 1 })
        expect(jsonText(quiet)).not.toMatch(/metadata|resourceIds|team-1/u)

        const noisy = toolResultJson(
          yield* tools.call('execute', { code: "async () => { console.log('hello'); emit({ step: 1 }); return 2 }" })
        )

        expect(noisy).toMatchObject({ status: 'completed', result: 2, emittedOutput: [{ step: 1 }] })
        expect(Object.keys(noisy).sort()).toEqual(['emittedOutput', 'logs', 'result', 'status'])
      })
    )

    test('describes the result envelope and one call line per common operation', () => {
      const description = registeredCodeModeTools().options('execute').description

      expect(description).toContain('Every operation call returns `{ ok: true, data }` or `{ ok: false, error }`')
      expect(description).toContain('result.data.items')
      expect(description).not.toContain('Before writing code')

      for (const path of executeDescriptionOperationPaths)
        expect(description.split('\n').filter(line => line.startsWith(`kitman.${path}(`))).toHaveLength(1)

      expect(description).toContain('kitman.teamTasks.list({ workspaceId?, teamId?, ')
      expect(description).toContain('kitman.changeRequests.list({ teamId?, ')
      expect(description).toContain('kitman.teamTasks.get({ workspaceId?, taskIdOrKey })')
      expect(description).toContain('kitman.runs.show({ runId })')
    })

    test('every operation the description lists has a descriptor', () => {
      const paths = new Set(publicOperationDescriptors.map(operation => operation.namespacePath.join('.')))

      expect(executeDescriptionOperationPaths.filter(path => !paths.has(path))).toEqual([])
    })

    test('keeps the generated operation lines under 1,500 characters', () => {
      const lines = executeOperationLines(publicOperationDescriptors)

      expect(lines).toHaveLength(executeDescriptionOperationPaths.length)
      expect(lines.join('\n').length).toBeLessThan(1_500)
    })

    test('lists the optional full argument and declares no output schema', () => {
      const tools = registeredCodeModeTools()
      const execute = tools.options('execute')

      expect(execute.outputSchema).toBeUndefined()
      expect(tools.options('resume').outputSchema).toBeUndefined()
      expect(execute.inputSchema).toMatchObject({
        required: ['code'],
        properties: { full: { type: 'boolean' } }
      })
    })
  })
})

type RegisteredTool = {
  readonly options: Parameters<CodeModeToolRegistrar['registerTool']>[1]
  readonly handler: Parameters<CodeModeToolRegistrar['registerTool']>[2]
}

function registeredCodeModeTools(options: Parameters<typeof registerCodeModeTools>[1] = {}) {
  const tools = new Map<string, RegisteredTool>()

  registerCodeModeTools(
    { registerTool: (name, toolOptions, handler) => tools.set(name, { options: toolOptions, handler }) },
    { dispatchOperation: () => Effect.die(new TestFailure({ message: 'should not dispatch' })), ...options }
  )

  const tool = (name: string) => {
    const registered = tools.get(name)

    if (registered === undefined) throw new TestFailure({ message: `Tool not registered: ${name}` })

    return registered
  }

  return {
    options: (name: string) => tool(name).options,
    call: (name: string, args: CodeModeOperationArguments) => Effect.promise(() => tool(name).handler(args))
  }
}

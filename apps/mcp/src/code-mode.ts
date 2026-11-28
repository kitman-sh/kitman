import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { publicOperationDescriptors, type KitmanOperationDescriptor } from '@kitman-sh/sdk/operations'
import type { CallToolResult } from '@modelcontextprotocol/server'
import * as Clock from 'effect/Clock'
import type * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Random from 'effect/Random'
import {
  createCodeModeHost,
  type CodeModeCapabilityExecutor,
  type CodeModeOperationDispatcher,
  type CodeModeOperationError,
  type CodeModePrepareOperationInput,
  type CodeModeReplayResult,
  type OperationArguments
} from './code-mode-host'
import { findCodeModeSkill, renderSkillsIndex } from './code-mode-skills'
import {
  createCodeModeExecutionStore,
  type CodeModeExecutionAction,
  type CodeModeExecutionOwner,
  type CodeModeExecutionPause,
  type CodeModeExecutionStore
} from './code-mode-lifecycle'
import { runMcpEffect } from './platform'
import { formatCodeModeResult, formatMcpToolError, McpToolInputError } from './result'
import { registerWaitRunTool, runWaiterFromOperations, type RunWaiter } from './run-wait-tool'

type CodeModeToolAnnotations = {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly idempotentHint?: boolean
}

type CodeModeJsonSchema = OperationArguments

/** What the MCP SDK's `fromJsonSchema` (or a test double) turns a JSON Schema into. */
type CodeModeToolSchema = object

/** What a tool call carries besides its arguments: the subset of the MCP SDK's request context Kitman's tools read. */
export type CodeModeToolCallContext = {
  readonly mcpReq: {
    readonly _meta?: { readonly progressToken?: string | number | undefined } | undefined
    readonly signal: AbortSignal
    readonly notify: (notification: {
      readonly method: 'notifications/progress'
      readonly params: { readonly progressToken: string | number; readonly progress: number; readonly message?: string }
    }) => Promise<void>
  }
}

export type CodeModeToolRegistrar = {
  readonly registerTool: (
    name: string,
    options: {
      readonly description: string
      readonly inputSchema: CodeModeToolSchema
      readonly outputSchema?: CodeModeToolSchema
      readonly annotations?: CodeModeToolAnnotations
    },
    handler: (args: OperationArguments, context?: CodeModeToolCallContext) => Promise<CallToolResult>
  ) => void
}

export type CodeModeExecutionPauseHookInput = {
  readonly pause: CodeModeExecutionPause
  readonly owner: CodeModeExecutionOwner
}

export type CodeModeExecutionDecisionInput = {
  readonly executionId: string
  readonly owner: CodeModeExecutionOwner
}

export type CodeModeExecutionSettledHookInput = {
  readonly executionId: string
  readonly owner: CodeModeExecutionOwner
  readonly action?: CodeModeExecutionAction
  readonly result: CallToolResult
}

export type RegisterCodeModeToolsOptions = {
  readonly adaptJsonSchema?: (schema: CodeModeJsonSchema) => CodeModeToolSchema
  readonly executeCapability?: CodeModeCapabilityExecutor
  readonly dispatchOperation?: CodeModeOperationDispatcher
  /** Backs `wait_run`; defaults to the `waitRun` operation of `dispatchOperation`. */
  readonly waitRun?: RunWaiter
  readonly prepareOperationInput?: CodeModePrepareOperationInput
  /** The session's Workspace as known so far, whose id an execute result leaves out. */
  readonly sessionWorkspaceId?: () => string | undefined
  readonly operations?: readonly KitmanOperationDescriptor[]
  readonly executionStore?: CodeModeExecutionStore<CallToolResult>
  readonly executionOwner?: CodeModeExecutionOwner | (() => CodeModeExecutionOwner)
  /** Persist safe pause metadata before returning waiting_for_interaction. */
  readonly onExecutionPaused?: (input: CodeModeExecutionPauseHookInput) => Effect.Effect<void, CodeModeOperationError>
  /** Resolve a decision recorded by an approval surface outside this MCP handler. */
  readonly resolveExecutionDecision?: (
    input: CodeModeExecutionDecisionInput
  ) => Effect.Effect<CodeModeExecutionAction | undefined, CodeModeOperationError>
  /** Mark durable approval state after the local continuation settles. */
  readonly onExecutionSettled?: (
    input: CodeModeExecutionSettledHookInput
  ) => Effect.Effect<void, CodeModeOperationError>
}

const SkillsInputSchema = {
  type: 'object',
  required: [],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1 }
  }
}

const ResumeInputSchema = {
  type: 'object',
  required: [],
  additionalProperties: false,
  properties: {
    executionId: { type: 'string', minLength: 1 },
    action: { type: 'string', enum: ['accept', 'reject', 'cancel'] },
    content: { type: 'object', additionalProperties: true }
  }
}

const ExecuteInputSchema = {
  type: 'object',
  required: ['code'],
  additionalProperties: false,
  properties: {
    code: { type: 'string', minLength: 1 },
    reason: { type: 'string', minLength: 1 },
    full: {
      type: 'boolean',
      description:
        "Return nested strings over 2,000 characters whole instead of cut, and keep Task ids beside their keys and the session's workspaceId."
    }
  }
}

const ToolOutputSchema = {
  type: 'object',
  additionalProperties: true
}

type RunCodeInput = {
  readonly code: string
  readonly reason?: string
  readonly full: boolean
  readonly approvals: ReadonlySet<string>
  readonly replayResults?: readonly CodeModeReplayResult[]
  readonly owner: CodeModeExecutionOwner
}

export function registerCodeModeTools(server: CodeModeToolRegistrar, options: RegisterCodeModeToolsOptions = {}) {
  const adapt = options.adaptJsonSchema ?? ((schema: CodeModeJsonSchema) => schema)
  const executeCapability = options.executeCapability
  const dispatchOperation = options.dispatchOperation
  const operations = options.operations ?? publicOperationDescriptors
  const executionStore = options.executionStore ?? createCodeModeExecutionStore<CallToolResult>()

  const resolveExecutionOwner = () =>
    RuntimeType.isFunction(options.executionOwner)
      ? options.executionOwner()
      : (options.executionOwner ?? { sessionId: 'local-process', actorDigest: 'local-process' })

  const pauseToken = Effect.runSync(newExecutionId)

  const runCode = (
    input: RunCodeInput
  ): Effect.Effect<CallToolResult, CodeModeOperationError, SecureRandom.SecureRandom> =>
    Effect.gen(function* () {
      const dispatcher = dispatchOperation ?? executeCapability

      if (dispatcher === undefined) return missingExecutorResult()
      const activeApprovals = new Set(input.approvals)

      const host = createCodeModeHost({
        dispatchOperation: dispatcher,
        ...(options.prepareOperationInput ? { prepareOperationInput: options.prepareOperationInput } : undefined),
        isOperationApproved: ({ operationName, args }) => {
          const key = operationApprovalKey(operationName, args)

          if (!activeApprovals.has(key)) return false
          activeApprovals.delete(key)

          return true
        },
        replayResults: input.replayResults ?? [],
        pauseToken,
        onApprovalRequired: ({ operationName, args, approvalPolicy, replayResults }) =>
          Effect.gen(function* () {
            let executionId = ''
            const details = approvalDetails(operationName, args)

            const pause = yield* executionStore.pause({
              owner: input.owner,
              interaction: {
                kind: 'approval',
                message: approvalPolicy.reason,
                operationName,
                args: summarizeArgs(args),
                ...(details === undefined ? undefined : { details }),
                approvalPolicy
              },
              continuation: () => {
                const approvals = new Set(input.approvals)
                approvals.add(operationApprovalKey(operationName, args))

                return runCode({
                  code: input.code,
                  ...(input.reason === undefined ? undefined : { reason: input.reason }),
                  full: input.full,
                  approvals,
                  replayResults,
                  owner: input.owner
                })
              },
              onDecision: action =>
                Effect.sync(() => {
                  let label = 'rejected'

                  if (action === 'cancel') label = 'canceled'
                  else if (action === 'decline') label = 'declined'

                  return formatCodeModeResult({
                    status: 'completed',
                    executionId,
                    result: {
                      ok: false,
                      error: { code: `execution_${label}`, message: `Paused execution ${label} by the user.` }
                    }
                  })
                })
            })

            executionId = pause.executionId

            if (options.onExecutionPaused !== undefined)
              yield* options.onExecutionPaused({ pause, owner: input.owner }).pipe(
                Effect.tapError(() =>
                  Effect.sync(() =>
                    executionStore.markUnknown({
                      owner: input.owner,
                      executionId,
                      reason: 'pause_persistence_failed'
                    })
                  )
                )
              )

            return pause
          }),
        operations
      })

      const result = yield* host.execute({
        code: input.code,
        ...(input.reason === undefined ? undefined : { reason: input.reason })
      })

      if (isPausedExecution(result.value, pauseToken)) return formatCodeModeResult(publicPauseValue(result.value))

      return formatCodeModeResult(
        {
          status: 'completed',
          result: result.value,
          ...(result.output.length > 0 ? { emittedOutput: result.output } : undefined),
          ...(result.logs.length > 0 ? { logs: result.logs } : undefined)
        },
        { full: input.full, workspaceId: options.sessionWorkspaceId?.() }
      )
    })

  server.registerTool(
    'execute',
    {
      description: [
        'Execute JavaScript with a typed host-side Kitman operation proxy. Credentials remain host-side and Kitman Cloud authorizes every operation.',
        'Every operation call returns `{ ok: true, data }` or `{ ok: false, error }`: `const result = await kitman.teamTasks.list({}); if (result.ok) return result.data.items`.',
        'Common calls (`?` marks optional; the proxy fills workspaceId and teamId):',
        ...executeOperationLines(operations),
        "Search Kitman's docs, for Kits, Agents, Loops and the CLI, with `kitman.docs.search({ query })` and read a section with `kitman.docs.read({ path })`.",
        `Available top-level namespaces: ${topLevelNamespaces(operations).join(', ')}`
      ].join('\n'),
      inputSchema: adapt(ExecuteInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
    },
    args =>
      runMcpEffect(
        Effect.gen(function* () {
          const reason = yield* optionalStringArg(args, 'reason')

          return yield* runCode({
            code: yield* stringArg(args, 'code'),
            ...(reason === undefined ? undefined : { reason }),
            full: yield* optionalBooleanArg(args, 'full'),
            approvals: new Set(),
            owner: resolveExecutionOwner()
          })
        }).pipe(Effect.catch(error => Effect.succeed(formatMcpToolError(codeModeSafeError(error)))))
      )
  )

  server.registerTool(
    'skills',
    {
      description:
        'Fetch an on-demand Code Mode skill. Call with no name to list skills; the "execute" skill has the Code Mode workflow.',
      inputSchema: adapt(SkillsInputSchema),
      outputSchema: adapt(ToolOutputSchema),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    args =>
      runMcpEffect(
        Effect.gen(function* () {
          const name = yield* optionalStringArg(args, 'name')
          const skill = name === undefined ? undefined : findCodeModeSkill(name)
          const text = skill?.body ?? renderSkillsIndex()

          return {
            content: [{ type: 'text', text }],
            structuredContent: skill ?? { skills: renderSkillsIndex() }
          } satisfies CallToolResult
        }).pipe(Effect.catch(error => Effect.succeed(formatMcpToolError(error))))
      )
  )

  server.registerTool(
    'resume',
    {
      description:
        'Resume a paused Code Mode execution. If the execution is unknown, expired, forbidden, or already settled, a structured unavailable status is returned.',
      inputSchema: adapt(ResumeInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    },
    args => runMcpEffect(resumeExecution(args).pipe(Effect.catch(error => Effect.succeed(formatMcpToolError(error)))))
  )

  registerWaitRunTool(
    server,
    adapt,
    options.waitRun ?? (dispatchOperation === undefined ? undefined : runWaiterFromOperations(dispatchOperation))
  )

  function resumeExecution(args: OperationArguments) {
    return Effect.gen(function* () {
      let executionId = yield* optionalStringArg(args, 'executionId')
      const action = yield* optionalResumeAction(args)
      const content = yield* optionalResumeContent(args)
      const owner = resolveExecutionOwner()
      let durableAction: CodeModeExecutionAction | undefined

      const resolveDecision = (id: string) =>
        options.resolveExecutionDecision?.({ executionId: id, owner }) ?? Effect.undefined

      if (executionId === undefined) {
        const paused = yield* executionStore.listForActor(owner.approvalActorDigest ?? owner.actorDigest)

        const decided = yield* Effect.forEach(
          paused,
          execution =>
            resolveDecision(execution.executionId).pipe(Effect.map(decision => ({ execution, action: decision }))),
          { concurrency: 'unbounded' }
        )

        const resumable = decided.filter(candidate => candidate.action !== undefined)

        if (resumable.length === 1) {
          executionId = resumable[0]?.execution.executionId
          durableAction = resumable[0]?.action
        } else if (paused.length === 1 && action !== undefined) executionId = paused[0]?.executionId
        else
          return formatCodeModeResult({
            status: 'execution_id_required',
            candidateExecutionIds: paused.map(execution => execution.executionId),
            message: 'Provide executionId when there is not exactly one approved paused execution.'
          })
      }

      if (executionId === undefined)
        return formatCodeModeResult({
          status: 'execution_id_required',
          candidateExecutionIds: [],
          message: 'No paused Code Mode execution is available for this actor.'
        })
      durableAction ??= yield* resolveDecision(executionId)

      if (action !== undefined && durableAction !== undefined && action !== durableAction)
        return formatCodeModeResult({
          status: 'idempotency_conflict',
          executionId,
          error: {
            code: 'IDEMPOTENCY_CONFLICT',
            message: 'Resume conflicts with the decision already recorded for this approval.'
          }
        })
      const resolvedAction = durableAction ?? action

      const outcome = yield* executionStore.resume({
        owner,
        executionId,
        ...(resolvedAction === undefined ? undefined : { action: resolvedAction }),
        ...(content === undefined ? undefined : { content })
      })

      if (outcome.status === 'settled') {
        if (options.onExecutionSettled !== undefined)
          yield* options.onExecutionSettled({
            executionId,
            owner,
            ...(resolvedAction === undefined ? undefined : { action: resolvedAction }),
            result: outcome.result
          })

        return outcome.result
      }

      if (outcome.status === 'invalid_action')
        return formatMcpToolError(new McpToolInputError({ message: 'action must be accept, reject, or cancel.' }))

      if (outcome.status === 'execution_not_found')
        return formatCodeModeResult({
          status: outcome.status,
          executionId,
          recovery: 're_execute',
          message: 'No paused Code Mode execution is available in this MCP host session.'
        })

      return formatCodeModeResult({
        status: outcome.status,
        executionId,
        ...(outcome.status === 'execution_unknown'
          ? {
              recovery: outcome.recovery,
              ...(outcome.reason === undefined ? undefined : { reason: outcome.reason })
            }
          : undefined),
        ...(outcome.status === 'execution_expired' ? { recovery: 'reconcile' } : undefined),
        ...(outcome.status === 'idempotency_conflict'
          ? {
              error: {
                code: 'IDEMPOTENCY_CONFLICT',
                message: 'Resume was already submitted with different action or content.'
              }
            }
          : undefined),
        ...(outcome.status === 'execution_forbidden'
          ? { message: 'This Code Mode execution is not available to the current owner.' }
          : undefined)
      })
    })
  }
}

function codeModeSafeError(error: CodeModeOperationError) {
  for (const marker of [
    'Multiple accessible Teams match the current repository',
    'Could not resolve a Team from the current repository'
  ]) {
    const index = error.message.indexOf(marker)

    if (index >= 0) return new McpToolInputError({ message: error.message.slice(index) })
  }

  return error
}

function stringArg(args: OperationArguments, key: string) {
  const value = args[key]

  return RuntimeType.isString(value) && value.length > 0
    ? Effect.succeed(value)
    : Effect.fail(new McpToolInputError({ message: `${key} is required.` }))
}

function optionalStringArg(args: OperationArguments, key: string) {
  const value = args[key]

  if (value === undefined) return Effect.undefined

  return RuntimeType.isString(value) && value.length > 0
    ? Effect.succeed(value)
    : Effect.fail(new McpToolInputError({ message: `${key} must be a non-empty string.` }))
}

function optionalBooleanArg(args: OperationArguments, key: string) {
  const value = args[key]

  if (value === undefined) return Effect.succeed(false)

  return RuntimeType.isBoolean(value)
    ? Effect.succeed(value)
    : Effect.fail(new McpToolInputError({ message: `${key} must be a boolean.` }))
}

function optionalResumeAction(args: OperationArguments) {
  const value = args.action

  if (value === undefined) return Effect.undefined

  if (RuntimeType.isOneOf(['accept', 'reject', 'decline', 'cancel'], value)) return Effect.succeed(value)

  return Effect.fail(new McpToolInputError({ message: 'action must be accept, reject, or cancel.' }))
}

function optionalResumeContent(args: OperationArguments) {
  const value = args.content

  if (value === undefined) return Effect.undefined

  if (isRecord(value)) return Effect.succeed(value)

  return Effect.fail(new McpToolInputError({ message: 'content must be an object.' }))
}

function missingExecutorResult(): CallToolResult {
  return {
    content: [{ type: 'text', text: 'Kitman Code Mode execute is not configured.' }],
    isError: true
  }
}

/** The operations the execute description lists, as their `kitman.<path>` paths. */
export const executeDescriptionOperationPaths = [
  'runs.list',
  'runs.show',
  'runs.start',
  'teamTasks.get',
  'teamTasks.list',
  'teamTasks.create',
  'teamTasks.edit',
  'teamTasks.changeState',
  'changeRequests.list',
  'taskThread.createEntry',
  'taskThread.listEntries',
  'teamTasks.search'
] as const

const proxyFilledParameters = new Set(['workspaceId', 'teamId'])

/** One `kitman.<path>({ … })` line per listed operation that has a descriptor. */
export function executeOperationLines(operations: readonly KitmanOperationDescriptor[]) {
  const byPath = new Map(operations.map(operation => [operation.namespacePath.join('.'), operation]))

  return executeDescriptionOperationPaths.flatMap(path => {
    const operation = byPath.get(path)

    if (operation === undefined) return []

    const parameters = objectFields(operation.inputSchema, proxyFilledParameters).map(({ name, optional, schema }) => {
      const fields = objectFields(schema, new Set())
      const nested = fields.length === 0 ? '' : `: { ${fields.map(field => fieldLabel(field)).join(', ')} }`

      return `${fieldLabel({ name, optional })}${nested}`
    })

    return [`kitman.${path}({ ${parameters.join(', ')} })`]
  })
}

function objectFields(schema: JsonValue | undefined, alwaysOptional: ReadonlySet<string>) {
  if (!isRecord(schema) || !isRecord(schema.properties)) return []
  const required = Array.isArray(schema.required) ? schema.required : []

  return Object.entries(schema.properties).map(([name, child]) => ({
    name,
    optional: alwaysOptional.has(name) || !required.includes(name),
    schema: child
  }))
}

function fieldLabel(field: { readonly name: string; readonly optional: boolean }) {
  return field.optional ? `${field.name}?` : field.name
}

function topLevelNamespaces(operations: readonly KitmanOperationDescriptor[]) {
  return [
    ...new Set(
      operations.flatMap(operation =>
        RuntimeType.isString(operation.namespacePath[0]) ? [operation.namespacePath[0]] : []
      )
    )
  ].sort()
}

const newExecutionId = Effect.gen(function* () {
  const entropy = yield* Random.nextInt
  const now = yield* Clock.currentTimeMillis

  return `exec_${entropy.toString(36)}_${now.toString(36)}`
})

function operationApprovalKey(operationName: string, args: OperationArguments) {
  return `${operationName}:${JSON.stringify(args)}`
}

function summarizeArgs(args: OperationArguments) {
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [key, sensitiveArgumentKey(key) ? '<redacted>' : summarizeValue(value)])
  )
}

function summarizeValue<ValueType>(value: ValueType): JsonValue {
  if (RuntimeType.isString(value)) return value.length > 120 ? `${value.slice(0, 119)}…` : value

  if (RuntimeType.isNumber(value)) return Number(value)

  if (RuntimeType.isBoolean(value)) return Boolean(value)

  if (value === null) return null

  if (Array.isArray(value)) return `[${value.length} items]`

  if (isRecord(value)) return `{${Object.keys(value).slice(0, 5).join(', ')}}`

  return RuntimeType.kindOf(value)
}

function approvalDetails(operationName: string, args: OperationArguments) {
  if (operationName !== 'updateWorkspace') return

  const workspaceId =
    RuntimeType.isString(args.workspaceId) && args.workspaceId.length > 0 ? args.workspaceId : undefined

  const input = isRecord(args.input) ? args.input : undefined
  const newName = RuntimeType.isString(input?.name) && input.name.length > 0 ? input.name : undefined
  const newSlug = RuntimeType.isString(input?.slug) && input.slug.length > 0 ? input.slug : undefined

  if (workspaceId === undefined && newName === undefined && newSlug === undefined) return

  return {
    ...(workspaceId === undefined ? undefined : { workspaceId }),
    ...(newName === undefined ? undefined : { newName }),
    ...(newSlug === undefined ? undefined : { newSlug })
  }
}

function sensitiveArgumentKey(key: string) {
  return /(?:password|token|secret|private[_-]?key|api[_-]?key|authorization|cookie|credential|url|uri)/iu.test(key)
}

function isPausedExecution<ValueType>(value: ValueType, pauseToken: string): value is ValueType & OperationArguments {
  return (
    isRecord(value) &&
    value.__kitmanPaused === true &&
    value.__kitmanPauseToken === pauseToken &&
    value.status === 'waiting_for_interaction' &&
    RuntimeType.isString(value.executionId)
  )
}

function publicPauseValue(value: OperationArguments) {
  const { __kitmanPaused: _paused, __kitmanPauseToken: _token, ...publicValue } = value

  return publicValue
}

function isRecord<ValueType>(value: ValueType): value is ValueType & OperationArguments {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

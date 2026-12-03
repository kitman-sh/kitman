import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import {
  dependentRequiredFields,
  publicOperationDescriptorByName,
  publicOperationDescriptors,
  type KitmanOperationApprovalPolicy,
  type KitmanOperationDescriptor
} from '@kitman-sh/sdk/operations'
import * as Clock from 'effect/Clock'
import type * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as Random from 'effect/Random'
import * as Result from 'effect/Result'
import { readDoc, searchDocs } from './docs/docs-search'
import { createCodeModeExecutor, type CodeModeExecutionError, type CodeModeExecutor } from './code-mode-executor'
import type { CodeModeExecutionPause } from './code-mode-lifecycle'
import { McpToolInputError, scopeGuideSuffix } from './result'

export type OperationArguments = JsonObject

type UnknownObject = JsonObject

type JsonSchemaObject = JsonObject

const jsonTypeNames = {
  string: 'a string',
  number: 'a number',
  integer: 'an integer',
  boolean: 'a boolean',
  array: 'an array',
  object: 'an object',
  null: 'null'
} as const

type JsonType = keyof typeof jsonTypeNames

type CodeModeOperationCall = {
  readonly operationName: string
  readonly status: 'ok' | 'error'
  readonly durationMs: number
  readonly resourceIds?: readonly string[]
}

/** Any failure an operation backend reports (tagged or native error); its message is shown to the sandboxed code. */
export type CodeModeOperationError = { readonly name: string; readonly message: string }

export type CodeModeCapabilityExecutor = (
  capability: string,
  args: OperationArguments
) => Effect.Effect<JsonValue, CodeModeOperationError>

export type CodeModeOperationDispatcher = (
  operationName: string,
  args: OperationArguments
) => Effect.Effect<JsonValue, CodeModeOperationError>

export type CodeModePrepareOperationInput = (
  operationName: string,
  args: OperationArguments
) => Effect.Effect<OperationArguments, CodeModeOperationError>

export type CodeModeReplayResult = {
  readonly operationName: string
  readonly args: OperationArguments
  readonly result: JsonValue
}

type CodeModeApprovalRequest = {
  readonly operationName: string
  readonly args: OperationArguments
  readonly approvalPolicy: Extract<KitmanOperationApprovalPolicy, { readonly mode: 'pause' }>
  readonly replayResults: readonly CodeModeReplayResult[]
}

type CodeModeHostExecution = {
  readonly value: JsonValue | undefined
  readonly output: readonly JsonValue[]
  readonly logs: readonly string[]
  readonly metadata: JsonObject
}

type CodeModeHost = {
  readonly execute: (input: {
    readonly code: string
    readonly reason?: string
  }) => Effect.Effect<CodeModeHostExecution, CodeModeExecutionError, SecureRandom.SecureRandom>
  readonly dispatch: (
    operationName: string,
    args: OperationArguments
  ) => Effect.Effect<JsonValue, CodeModeOperationError>
}

type CreateCodeModeHostOptions = {
  readonly executeCapability?: CodeModeCapabilityExecutor
  readonly dispatchOperation?: CodeModeOperationDispatcher
  readonly prepareOperationInput?: CodeModePrepareOperationInput
  readonly onApprovalRequired?: (
    request: CodeModeApprovalRequest
  ) => Effect.Effect<string | CodeModeExecutionPause, CodeModeOperationError, SecureRandom.SecureRandom>
  readonly isOperationApproved?: (request: CodeModeApprovalRequest) => boolean
  readonly replayResults?: readonly CodeModeReplayResult[]
  readonly pauseToken?: string
  readonly executor?: CodeModeExecutor
  readonly operations?: readonly KitmanOperationDescriptor[]
}

export function createCodeModeHost(options: CreateCodeModeHostOptions): CodeModeHost {
  const operations = options.operations ?? publicOperationDescriptors
  const descriptors = new Map(operations.map(operation => [operation.name, operation]))
  const executor = options.executor ?? createCodeModeExecutor()
  const calls: CodeModeOperationCall[] = []
  const replayResults: CodeModeReplayResult[] = []
  const pauseToken = options.pauseToken ?? Effect.runSync(newPauseToken)
  let replayCursor = 0

  const prepareArgs = Effect.fnUntraced(function* (operationName: string, args: OperationArguments) {
    const descriptor = descriptors.get(operationName) ?? publicOperationDescriptorByName.get(operationName)

    if (descriptor === undefined)
      return yield* new McpToolInputError({ message: `Unknown Kitman Code Mode operation ${operationName}` })

    const rawPreparedArgs =
      options.prepareOperationInput === undefined ? args : yield* options.prepareOperationInput(operationName, args)

    const preparedArgs = unwrapCallEnvelopes(rawPreparedArgs)

    if (!RuntimeType.isJsonObject(preparedArgs))
      return yield* new McpToolInputError({ message: `${descriptor.name} input must be an object.` })

    yield* validateObjectInput(descriptor, preparedArgs)

    return { descriptor, preparedArgs }
  })

  const dispatchPrepared = Effect.fnUntraced(function* (
    operationName: string,
    preparedArgs: OperationArguments,
    descriptor: KitmanOperationDescriptor
  ) {
    const startedAt = yield* Clock.currentTimeMillis

    const backend =
      options.dispatchOperation ??
      options.executeCapability ??
      (() => Effect.fail(new McpToolInputError({ message: 'Kitman Code Mode dispatch is not configured.' })))

    return yield* backend(operationName, preparedArgs).pipe(
      Effect.tap(output => validateOperationOutput(descriptor, output)),
      Effect.tap(output =>
        Clock.currentTimeMillis.pipe(
          Effect.map(now =>
            calls.push({ operationName, status: 'ok', durationMs: now - startedAt, resourceIds: resourceIds(output) })
          )
        )
      ),
      Effect.tapError(() =>
        Clock.currentTimeMillis.pipe(
          Effect.map(now => calls.push({ operationName, status: 'error', durationMs: now - startedAt }))
        )
      )
    )
  })

  const dispatch = Effect.fnUntraced(function* (operationName: string, args: OperationArguments) {
    const { descriptor, preparedArgs } = yield* prepareArgs(operationName, args)

    return yield* dispatchPrepared(operationName, preparedArgs, descriptor)
  })

  const sandboxDispatch = Effect.fnUntraced(function* (
    operationName: string,
    args: OperationArguments
  ): Effect.fn.Return<JsonValue, never, SecureRandom.SecureRandom> {
    if (operationName === '__kitman_describe_operation') return describeOperation(descriptors, args)

    if (operationName === '__kitman_docs_search')
      return searchDocs({
        query: RuntimeType.isString(args.query) ? args.query : '',
        limit: RuntimeType.isNumber(args.limit) ? args.limit : undefined
      })

    if (operationName === '__kitman_docs_read')
      return readDoc({ path: RuntimeType.isString(args.path) ? args.path : '' })
    const prepared = yield* Effect.result(prepareArgs(operationName, args))

    if (Result.isFailure(prepared)) return { ok: false, error: safeToolError(prepared.failure) }
    const { descriptor, preparedArgs } = prepared.success
    const replay = replayResult(operationName, preparedArgs, options.replayResults ?? [], replayCursor)

    if (replay instanceof McpToolInputError)
      return { __kitmanAbort: true, result: { ok: false, error: safeToolError(replay) } }

    if (replay !== undefined) {
      replayCursor += 1
      replayResults.push(replay)

      return replay.result
    }

    if (descriptor.approvalPolicy.mode === 'pause' && options.onApprovalRequired !== undefined) {
      const request = {
        operationName,
        args: preparedArgs,
        approvalPolicy: descriptor.approvalPolicy,
        replayResults: [...replayResults]
      }

      if (options.isOperationApproved?.(request) !== true) {
        const pause = yield* Effect.result(options.onApprovalRequired(request))

        if (Result.isFailure(pause)) return { ok: false, error: safeToolError(pause.failure) }
        const executionId = RuntimeType.isString(pause.success) ? pause.success : pause.success.executionId

        return {
          __kitmanPaused: true,
          __kitmanPauseToken: pauseToken,
          ...(RuntimeType.isString(pause.success) ? undefined : pause.success),
          status: 'waiting_for_interaction',
          executionId,
          interaction: {
            kind: 'approval',
            message: descriptor.approvalPolicy.reason,
            operationName,
            args: summarizeArgs(preparedArgs),
            approvalPolicy: descriptor.approvalPolicy
          }
        }
      }
    }

    const outcome = yield* Effect.result(dispatchPrepared(operationName, preparedArgs, descriptor))

    const result: JsonObject = Result.isSuccess(outcome)
      ? { ok: true, data: outcome.success }
      : { ok: false, error: safeToolError(outcome.failure) }

    replayResults.push({ operationName, args: preparedArgs, result })

    return result
  })

  return {
    execute: input =>
      Effect.gen(function* () {
        calls.length = 0
        const result = yield* executor.execute({ code: input.code, operations, dispatch: sandboxDispatch })

        return {
          value: result.value,
          output: result.output,
          logs: result.logs,
          metadata: { ...result.metadata, operations: [...calls] }
        }
      }),
    dispatch
  }
}

function describeOperation(
  descriptors: ReadonlyMap<string, KitmanOperationDescriptor>,
  args: OperationArguments
): JsonValue {
  const name = RuntimeType.isString(args.name) ? args.name : undefined

  const path = RuntimeType.isString(args.path)
    ? args.path
    : Array.isArray(args.path) && args.path.every(RuntimeType.isString)
      ? args.path.join('.')
      : undefined

  const operation = [...descriptors.values()].find(
    candidate => candidate.name === name || candidate.namespacePath.join('.') === path
  )

  if (operation !== undefined) {
    const described = { ...operation, path: operation.namespacePath.join('.'), operationName: operation.name }

    if (args.full === true) return described
    const { outputSchema: _outputSchema, ...brief } = described

    return { ...brief, omitted: { outputSchema: 'Pass `full: true` for the output JSON Schema.' } }
  }

  const query = name ?? path ?? ''

  const suggestions = [...descriptors.values()]
    .filter(
      candidate =>
        query.length > 0 &&
        `${candidate.name} ${candidate.namespacePath.join('.')}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())
    )
    .slice(0, 5)
    .map(candidate => candidate.namespacePath.join('.'))

  return {
    error: {
      code: 'operation_not_found',
      message: `${query.length > 0 ? `Operation not found: ${query}.` : 'Operation not found.'} Pass a dotted \`path\`, such as \`path: 'runs.answer'\`, or a \`name\`, such as \`name: 'answerRun'\`.`,
      suggestions
    }
  }
}

function validateObjectInput(operation: KitmanOperationDescriptor, args: OperationArguments) {
  return Effect.try({
    try: () => validateSchemaValue(operation.name, 'input', operation.inputSchema, args),
    catch: error =>
      new McpToolInputError({ message: error instanceof Error ? error.message : `${operation.name} input is invalid.` })
  })
}

function validateSchemaValue<SchemaType, ValueType>(
  operationName: string,
  path: string,
  schema: SchemaType,
  value: ValueType,
  unionBranch = false
) {
  if (!isRecord(schema)) return

  if (Array.isArray(schema.anyOf)) {
    const refusals = schema.anyOf.flatMap(form => schemaRefusal(operationName, path, form, value))

    if (refusals.length === schema.anyOf.length) throw new Error(`${operationName} ${path} ${refusals.join(', or ')}`)
  }

  const types = declaredTypes(schema)
  const type = types.find(candidate => matchesType(candidate, value))

  if (types.length > 0 && type === undefined)
    throw new Error(`${operationName} ${path} must be ${types.map(name => jsonTypeNames[name]).join(' or ')}.`)

  // A nullable enum's values leave out null.
  if (type === 'null') return

  if (type === 'object' && isRecord(value)) validateObjectSchemaValue(operationName, path, schema, value, unionBranch)

  if (type === 'array' && Array.isArray(value)) validateArraySchemaValue(operationName, path, schema, value)

  if (RuntimeType.isNumber(value) && RuntimeType.isNumber(schema.minimum) && value < schema.minimum)
    throw new Error(`${operationName} ${path} must be at least ${schema.minimum}.`)

  if (RuntimeType.isNumber(value) && RuntimeType.isNumber(schema.maximum) && value > schema.maximum)
    throw new Error(`${operationName} ${path} must be at most ${schema.maximum}.`)

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new Error(`${operationName} ${path} must be one of: ${schema.enum.join(', ')}.`)
  }
}

/** Why `value` does not fit `schema`, after the path, or nothing when it does. */
function schemaRefusal<SchemaType, ValueType>(
  operationName: string,
  path: string,
  schema: SchemaType,
  value: ValueType
) {
  try {
    validateSchemaValue(operationName, path, schema, value, true)

    return []
  } catch (error) {
    return [
      error instanceof Error ? error.message.replace(`${operationName} ${path} `, '').replace(/\.$/u, '') : 'is invalid'
    ]
  }
}

function declaredTypes(schema: JsonSchemaObject): readonly JsonType[] {
  const declared = Array.isArray(schema.type) ? schema.type : [schema.type]

  return declared.filter(isJsonType)
}

function isJsonType<ValueType>(value: ValueType): value is ValueType & JsonType {
  return RuntimeType.isString(value) && RuntimeType.isKeyOf(jsonTypeNames, value)
}

function matchesType<ValueType>(type: JsonType, value: ValueType) {
  switch (type) {
    case 'string':
      return RuntimeType.isString(value)
    case 'number':
      return RuntimeType.isNumber(value)
    case 'integer':
      return Number.isInteger(value)
    case 'boolean':
      return RuntimeType.isBoolean(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return isRecord(value)
    case 'null':
      return value === null
  }
}

function validateArraySchemaValue(
  operationName: string,
  path: string,
  schema: JsonSchemaObject,
  value: readonly JsonValue[]
) {
  for (const [index, item] of value.entries())
    validateSchemaValue(operationName, `${path}.${index}`, schema.items, item)
}

function validateObjectSchemaValue(
  operationName: string,
  path: string,
  schema: JsonSchemaObject,
  value: UnknownObject,
  unionBranch: boolean
) {
  const required = Array.isArray(schema.required) ? schema.required : []

  for (const key of required) {
    if (RuntimeType.isString(key) && value[key] === undefined)
      throw new Error(`${operationName} ${path} is missing required field ${key}.`)
  }

  for (const [field, needed] of dependentRequiredFields(schema)) {
    if (value[field] === undefined) continue

    for (const key of needed) {
      if (value[key] === undefined)
        throw new Error(`${operationName} ${path} is missing field ${key}, required with ${field}.`)
    }
  }

  const properties = isRecord(schema.properties) ? new Set(Object.keys(schema.properties)) : undefined
  // A form of a union takes the other fields it publishes; any other body refuses them, to catch a misspelled field.
  const takesOtherFields = unionBranch && schema.additionalProperties !== false

  if (properties !== undefined && !takesOtherFields) {
    for (const key of Object.keys(value)) {
      if (!properties.has(key))
        throw new Error(
          `${operationName} ${path} contains unknown field ${key}. It takes: ${[...properties].join(', ')}.`
        )
    }
  }

  if (!isRecord(schema.properties)) return

  for (const [key, childSchema] of Object.entries(schema.properties)) {
    const child = value[key]

    if (child !== undefined) validateSchemaValue(operationName, `${path}.${key}`, childSchema, child)
  }
}

function validateOperationOutput(operation: KitmanOperationDescriptor, output: JsonValue) {
  if (operation.outputSchema.type === 'object' && !isRecord(output))
    return Effect.fail(
      new McpToolInputError({ message: `${operation.name} output did not match the public operation envelope.` })
    )

  return Effect.void
}

function replayResult(
  operationName: string,
  args: OperationArguments,
  replayResults: readonly CodeModeReplayResult[],
  cursor: number
): CodeModeReplayResult | McpToolInputError | undefined {
  const candidate = replayResults[cursor]

  if (candidate === undefined) return undefined

  if (candidate.operationName !== operationName)
    return new McpToolInputError({
      message: `Code Mode replay diverged at operation ${operationName}; expected ${candidate.operationName}.`
    })

  if (operationApprovalKey(candidate.operationName, candidate.args) !== operationApprovalKey(operationName, args))
    return new McpToolInputError({
      message: `Code Mode replay diverged for operation ${operationName}; arguments changed before resume.`
    })

  return candidate
}

function operationApprovalKey(operationName: string, args: OperationArguments) {
  return `${operationName}:${JSON.stringify(args)}`
}

const newPauseToken = Effect.gen(function* () {
  const entropy = yield* Random.nextInt
  const now = yield* Clock.currentTimeMillis

  return `pause_${entropy.toString(36)}_${now.toString(36)}`
})

function summarizeArgs(args: OperationArguments) {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => [key, summarizeValue(value)]))
}

function summarizeValue<ValueType>(value: ValueType) {
  if (RuntimeType.isString(value)) return value.length > 120 ? `${value.slice(0, 119)}…` : value

  if (RuntimeType.isNumber(value) || RuntimeType.isBoolean(value) || value === null) return value

  if (Array.isArray(value)) return `[${value.length} items]`

  if (isRecord(value)) return `{${Object.keys(value).slice(0, 5).join(', ')}}`

  return RuntimeType.kindOf(value)
}

function unwrapCallEnvelopes(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(unwrapCallEnvelopes)

  if (!RuntimeType.isJsonObject(value)) return value

  if (value.ok === true && 'data' in value) return unwrapCallEnvelopes(value.data ?? null)

  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrapCallEnvelopes(item)]))
}

function safeToolError(error: CodeModeOperationError) {
  const message = error.message.length > 0 ? sanitizeErrorMessage(error.message) : 'Kitman operation failed.'
  const scopeMissing = error instanceof KitmanClientError && error.code === 'TaskScopeMissing'

  return {
    code: error.name.length > 0 ? error.name : 'kitman_operation_error',
    message: scopeMissing ? `${message}${scopeGuideSuffix}` : message
  }
}

function sanitizeErrorMessage(value: string) {
  return value
    .replace(/https?:\/\/[^\s?]+\?[^\s]+/gu, url => `${url.slice(0, url.indexOf('?'))}?<redacted>`)
    .replace(/(bearer\s+)[^\s]+/giu, '$1<redacted>')
    .replace(/((?:token|secret|private[_-]?key)\s*[=:]\s*)[^\s,;]+/giu, '$1<redacted>')
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim()
}

function isRecord<ValueType>(value: ValueType): value is ValueType & UnknownObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function resourceIds<ValueType>(value: ValueType) {
  const ids = new Set<string>()

  const visit = <ItemType>(item: ItemType) => {
    if (Array.isArray(item)) {
      for (const child of item) visit(child)

      return
    }

    if (!isRecord(item)) return

    for (const key of ['id', 'workspaceId', 'teamId', 'taskId', 'sessionId', 'contextPackId', 'agentRunId']) {
      const value = item[key]

      if (RuntimeType.isString(value) && value.length > 0) ids.add(`${key}:${value}`)
    }

    for (const child of Object.values(item)) visit(child)
  }

  visit(value)

  return [...ids].slice(0, 20)
}

import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { redactResponseSurface } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { scopeTasksText } from '@kitman/core/scope-tasks.generated'
import * as Data from 'effect/Data'
import { AgentAuthClientError } from './agent-auth-client'

const SummaryFieldMaxLength = 120

const ErrorMessageMaxLength = 500

const NestedTextMaxLength = 2_000

export const scopeGuideSuffix = `\n\n${scopeTasksText}`

/** What the agent reads of an `execute` or `resume` result. */
export type CodeModeResultOptions = {
  /** Return nested strings whole, Task ids beside their keys and the session's `workspaceId`s too. */
  readonly full?: boolean
  /** The session's Workspace, whose id a result leaves out. */
  readonly workspaceId?: string | undefined
}

const TaskKeyPattern = /^[A-Z][A-Z0-9]{1,6}-[1-9][0-9]*$/

type McpOutputObject = {
  readonly [field: string]: JsonValue
}

export function formatMcpToolSuccess<OutputType>(capability: string, output: OutputType): CallToolResult {
  const safeOutput = preserveExecutionPauseMetadata(output, redactResponseSurface(output))
  const outputSummary = toolOutputSummary(safeOutput)

  return {
    content: [{ type: 'text', text: `${capability} completed.${outputSummary}` }],
    ...(isRecord(safeOutput) ? { structuredContent: safeOutput } : undefined)
  }
}

/**
 * A Code Mode result as one compact JSON text and no structuredContent, which Claude Code would show instead.
 * Unless `full` is set, what `result`, `emittedOutput` and `logs` nest is slimmed: long strings are cut, a Task's `id`
 * beside its key and each `workspaceId` equal to the session's are left out. A string `result` is never cut, nor is
 * `TaskScopeMissing`'s message.
 */
export function formatCodeModeResult<OutputType>(output: OutputType, options: CodeModeResultOptions = {}) {
  const safeOutput = preserveExecutionPauseMetadata(output, redactResponseSurface(output))
  const shown = options.full === true || !isRecord(safeOutput) ? safeOutput : slimCodeModeFields(safeOutput, options)

  return { content: [{ type: 'text', text: encodeJsonStringSync(shown) }] } satisfies CallToolResult
}

function slimCodeModeFields(output: McpOutputObject, options: CodeModeResultOptions): McpOutputObject {
  const slim = (value: JsonValue) => slimNested(value, options.workspaceId)

  return Object.fromEntries(
    Object.entries(output).map(([key, value]) => {
      if (key === 'result' && !RuntimeType.isString(value)) return [key, slim(value)]

      if ((key === 'emittedOutput' || key === 'logs') && Array.isArray(value)) return [key, slim(value)]

      return [key, value]
    })
  )
}

function slimNested(value: JsonValue, workspaceId: string | undefined): JsonValue {
  if (RuntimeType.isString(value)) return cutText(value)

  if (Array.isArray(value)) return value.map(item => slimNested(item, workspaceId))

  if (!isRecord(value)) return value

  const isTask = RuntimeType.isString(value.key) && TaskKeyPattern.test(value.key)

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, child]) => {
      if (key === 'id' && isTask) return []

      if (key === 'workspaceId' && workspaceId !== undefined && child === workspaceId) return []

      return [[key, slimNested(child, workspaceId)]]
    })
  )
}

function cutText(value: string) {
  if (value.length <= NestedTextMaxLength || value.endsWith(scopeGuideSuffix)) return value

  return `${value.slice(0, NestedTextMaxLength)}…[cut ${value.length - NestedTextMaxLength} characters; return this field on its own or call execute with full: true]`
}

export function formatMcpToolError<ErrorType>(error: ErrorType): CallToolResult {
  return {
    content: [{ type: 'text', text: safeErrorMessage(error) }],
    isError: true
  }
}

function preserveExecutionPauseMetadata<OutputType, SafeOutputType>(output: OutputType, safeOutput: SafeOutputType) {
  if (!isRecord(output) || output.status !== 'waiting_for_interaction' || !isRecord(safeOutput)) return safeOutput

  return {
    ...safeOutput,
    status: 'waiting_for_interaction',
    ...(RuntimeType.isString(output.executionId) ? { executionId: output.executionId } : undefined),
    ...(RuntimeType.isNumber(output.ttlMs) && Number.isFinite(output.ttlMs) ? { ttlMs: output.ttlMs } : undefined),
    ...(RuntimeType.isString(output.createdAt) ? { createdAt: output.createdAt } : undefined),
    ...(RuntimeType.isString(output.expiresAt) ? { expiresAt: output.expiresAt } : undefined),
    ...(isRecord(safeOutput.interaction) ? { interaction: safeOutput.interaction } : undefined)
  }
}

function safeErrorMessage<ErrorType>(error: ErrorType) {
  if (error instanceof AgentAuthClientError) return agentAuthErrorMessage(error)

  if (error instanceof McpToolInputError) return error.message

  if (error instanceof Error && error.message.length > 0)
    return `Kitman MCP tool failed: ${sanitizeErrorMessage(error.message)}`

  return 'Kitman MCP tool failed.'
}

function agentAuthErrorMessage(error: AgentAuthClientError) {
  if (error.code !== 'capability_not_granted') return error.message

  return `${error.message}\n\nKitman MCP recovery: refresh the delegated MCP grants with an active Kitman CLI session, then restart \`kitman mcp\`. If auth or grant refresh is unavailable, stop and report a Kitman grant/auth blocker. Do not fall back to local task files, local docs, raw REST calls, or hidden shadow state.`
}

export class McpToolInputError extends Data.TaggedError('McpToolInputError')<{ readonly message: string }> {}

function isRecord<ValueType>(value: ValueType): value is ValueType & McpOutputObject {
  return RuntimeType.isObject(value) && value !== null && !Array.isArray(value)
}

function toolOutputSummary<OutputType>(output: OutputType) {
  if (Array.isArray(output)) return itemListSummary(output)

  if (!isRecord(output)) return ''

  if (output.result !== undefined) return toolOutputSummary(output.result)

  const items = output.items

  if (Array.isArray(items)) return itemListSummary(items)

  const teamContextSummary = resolverTeamContextSummary(output)

  if (teamContextSummary.length > 0) return teamContextSummary

  const task = output.task

  if (isRecord(task)) return `\ntask: ${recordSummary(task)}`

  const repoBinding = output.repoBinding

  if (isRecord(repoBinding)) return `\nrepoBinding: ${recordSummary(repoBinding)}`

  return ''
}

function resolverTeamContextSummary(output: McpOutputObject) {
  if (!RuntimeType.isString(output.resolutionSource)) return ''

  const lines = [
    `workspaceId: ${stringOrNull(output.workspaceId)}`,
    `preferredTeamId: ${stringOrNull(output.preferredTeamId)}`,
    `resolutionSource: ${sanitizeSummaryField(output.resolutionSource)}`
  ]

  const warnings = output.warnings

  if (Array.isArray(warnings)) {
    lines.push(
      `warnings: ${warnings.length === 0 ? '[]' : warnings.map(warning => (RuntimeType.isString(warning) ? sanitizeSummaryField(warning) : primitiveSummary(warning))).join('; ')}`
    )
  }

  return `\n${lines.join('\n')}`
}

function stringOrNull<ValueType>(value: ValueType) {
  return RuntimeType.isString(value) && value.length > 0 ? sanitizeSummaryField(value) : 'null'
}

function itemListSummary(items: ReadonlyArray<unknown>) {
  if (items.length === 0) return '\nNo items returned.'

  const rows = items.slice(0, 10).map(item => `- ${isRecord(item) ? recordSummary(item) : primitiveSummary(item)}`)
  const remaining = items.length - rows.length

  return `\nItems (${items.length}):\n${rows.join('\n')}${remaining > 0 ? `\n...and ${remaining} more.` : ''}`
}

function recordSummary(record: McpOutputObject) {
  const operation = operationDescriptorSummary(record)

  if (operation.length > 0) return operation

  const parts = [
    stringField(record, 'id'),
    stringField(record, 'title'),
    stringField(record, 'status'),
    repositorySummary(record),
    stringField(record, 'teamId')
  ].filter(part => part.length > 0)

  if (parts.length > 0) return parts.join(' | ')

  const keys = Object.keys(record)
    .slice(0, 3)
    .map(sanitizeSummaryField)
    .filter(key => key.length > 0)

  return keys.length > 0 ? `fields: ${keys.join(', ')}` : '(empty object)'
}

function operationDescriptorSummary(record: McpOutputObject) {
  const name = stringField(record, 'name')
  const summary = stringField(record, 'summary')

  if (name.length === 0 || summary.length === 0 || !Array.isArray(record.namespacePath)) return ''

  const path = record.namespacePath.every(part => RuntimeType.isString(part)) ? record.namespacePath.join('.') : ''
  const parameters = sdkParameterSummary(record.sdk)
  const required = schemaRequiredSummary(record.inputSchema)

  const examples = Array.isArray(record.examples)
    ? record.examples
        .filter(example => RuntimeType.isString(example))
        .slice(0, 2)
        .map(sanitizeSummaryField)
        .join('; ')
    : ''

  const parts = [
    name,
    path.length > 0 ? `kitman.${sanitizeSummaryField(path)}(...)` : '',
    parameters.length > 0 ? `params: ${parameters}` : '',
    required.length > 0 ? `required: ${required}` : '',
    summary,
    examples.length > 0 ? `examples: ${examples}` : ''
  ].filter(part => part.length > 0)

  return parts.join(' | ')
}

function sdkParameterSummary<ValueType>(value: ValueType) {
  if (!isRecord(value)) return ''
  const parameters = value.parameters

  if (!Array.isArray(parameters)) return ''

  return parameters
    .flatMap(parameter => {
      if (!isRecord(parameter)) return []
      const name = parameter.name

      if (!RuntimeType.isString(name) || name.length === 0) return []
      const required = parameter.required === false ? '?' : ''

      return [`${sanitizeSummaryField(name)}${required}`]
    })
    .join(', ')
}

function schemaRequiredSummary<ValueType>(value: ValueType) {
  if (!isRecord(value) || !Array.isArray(value.required)) return ''

  return value.required
    .filter(item => RuntimeType.isString(item))
    .map(sanitizeSummaryField)
    .join(', ')
}

function primitiveSummary<ValueType>(value: ValueType) {
  if (value === null) return 'null'

  return `${RuntimeType.kindOf(value)} value`
}

function repositorySummary(record: McpOutputObject) {
  const provider = stringField(record, 'provider')
  const host = stringField(record, 'host')
  const owner = stringField(record, 'owner')
  const name = stringField(record, 'name')
  const repository = [host, owner, name].filter(part => part.length > 0).join('/')

  return [provider, repository].filter(part => part.length > 0).join(' ')
}

function stringField(record: McpOutputObject, key: string) {
  const value = record[key]

  return RuntimeType.isString(value) ? sanitizeSummaryField(value) : ''
}

function sanitizeSummaryField(value: string) {
  const singleLine = value.replace(/[\p{C}\s]+/gu, ' ').trim()

  if (singleLine.length <= SummaryFieldMaxLength) return singleLine

  return `${singleLine.slice(0, SummaryFieldMaxLength - 1)}…`
}

function sanitizeErrorMessage(value: string) {
  const singleLine = value
    .replace(/__KITMAN_PAUSED__.*$/u, '<redacted internal pause marker>')
    .replace(/https?:\/\/[^\s?]+\?[^\s]+/gu, url => `${url.slice(0, url.indexOf('?'))}?<redacted>`)
    .replace(/(bearer\s+)[^\s]+/giu, '$1<redacted>')
    .replace(/((?:token|secret|private[_-]?key)\s*[=:]\s*)[^\s,;]+/giu, '$1<redacted>')
    .replace(/[\p{C}\s]+/gu, ' ')
    .trim()

  if (singleLine.length <= ErrorMessageMaxLength) return singleLine

  return `${singleLine.slice(0, ErrorMessageMaxLength - 1)}…`
}

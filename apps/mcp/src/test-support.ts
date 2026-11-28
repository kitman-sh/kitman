import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { TestFailure } from '@kitman/core/test-failure'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'
import * as Effect from 'effect/Effect'

/** JSON text of a test value, for substring assertions over whole results. */
export function jsonText<Value>(value: Value) {
  return encodeJsonStringSync(RuntimeType.toJsonValue(value))
}

/** Calls a tool registered on an MCP server the way the SDK transport would. */
export function registeredToolExecutor(server: McpServer, name: string) {
  const tools = Object.getOwnPropertyDescriptor(server, '_registeredTools')?.value

  const tool =
    RuntimeType.isObject(tools) && tools !== null ? Object.getOwnPropertyDescriptor(tools, name)?.value : undefined

  const executor =
    RuntimeType.isObject(tool) && tool !== null ? Object.getOwnPropertyDescriptor(tool, 'executor')?.value : undefined

  return (args: JsonObject) =>
    RuntimeType.isFunction(executor)
      ? Effect.promise(() => Promise.resolve<CallToolResult>(executor.call(tool, args, {})))
      : Effect.fail(new TestFailure({ message: `Tool executor not registered: ${name}` }))
}

/** The JSON-RPC response an MCP HTTP response carries, read from its SSE events or its JSON body. */
export function mcpResponseJson(response: Response): Promise<JsonValue> {
  const message = (response.headers.get('content-type') ?? '').includes('text/event-stream')
    ? response.text().then(text =>
        text
          .split('\n')
          .filter(line => line.startsWith('data:') && line.length > 'data:'.length)
          .map(line => decodeJsonStringSync(line.slice('data:'.length)))
          .findLast(event => RuntimeType.isJsonObject(event) && 'id' in event)
      )
    : response.json().then(value => RuntimeType.toJsonValue(value))

  return message.then(value => value ?? null)
}

/** The JSON object held by the one text content of an `execute` or `resume` result, or of a JSON-RPC response's. */
export function toolResultJson<Result>(result: Result): JsonObject {
  const value = RuntimeType.toJsonValue(result)
  const toolResult = RuntimeType.isJsonObject(value) && RuntimeType.isJsonObject(value.result) ? value.result : value
  const content = RuntimeType.isJsonObject(toolResult) ? toolResult.content : undefined
  const [text, ...rest] = Array.isArray(content) ? content : []

  const json =
    RuntimeType.isJsonObject(text) && text.type === 'text' && RuntimeType.isString(text.text) && rest.length === 0
      ? decodeJsonStringSync(text.text)
      : undefined

  if (!RuntimeType.isJsonObject(json)) throw new TestFailure({ message: 'Expected one JSON object text content' })

  return json
}

/** The `executionId` of a paused `execute` result. */
export function toolResultExecutionId<Result>(result: Result) {
  const executionId = toolResultJson(result).executionId

  if (!RuntimeType.isString(executionId)) throw new TestFailure({ message: 'Expected a paused execution id' })

  return executionId
}

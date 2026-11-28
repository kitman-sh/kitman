import { RunWaitUntils, type RunWaitUntil } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import type { CodeModeToolCallContext, CodeModeToolRegistrar } from './code-mode'
import type { CodeModeOperationDispatcher, CodeModeOperationError, OperationArguments } from './code-mode-host'
import { runMcpEffect } from './platform'
import { formatMcpToolError, formatMcpToolSuccess, McpToolInputError } from './result'

/** The longest single wait Kitman's API serves; Bun drops a request idle for 10 seconds. */
export const RunWaitMaxSeconds = 8

export type RunWaitRequest = { readonly runId: string; readonly until: RunWaitUntil; readonly timeoutSeconds: number }

/** One short, authorized wait on a Run, at most `RunWaitMaxSeconds` long. */
export type RunWaiter = (request: RunWaitRequest) => Effect.Effect<JsonValue, CodeModeOperationError>

export const runWaiterFromOperations =
  (dispatch: CodeModeOperationDispatcher): RunWaiter =>
  request =>
    dispatch('waitRun', {
      runId: request.runId,
      options: { until: request.until, timeoutSeconds: request.timeoutSeconds }
    })

const WaitRunInputSchema = {
  type: 'object',
  required: ['run'],
  additionalProperties: false,
  properties: {
    run: { type: 'string', minLength: 1, description: 'The Run’s id.' },
    until: {
      type: 'string',
      enum: [...RunWaitUntils],
      description:
        '`attention` (default) returns on an open Question or when the Run settles; `finished` only when it settles.'
    },
    timeoutSeconds: {
      type: 'number',
      minimum: 0,
      description: 'Return reason `timeout` once this many seconds pass. Leave out to wait as long as the Run takes.'
    }
  }
}

const ToolOutputSchema = { type: 'object', additionalProperties: true }

export function registerWaitRunTool(
  server: CodeModeToolRegistrar,
  adapt: (schema: OperationArguments) => object,
  waitOnce: RunWaiter | undefined
) {
  server.registerTool(
    'wait_run',
    {
      description:
        'Wait on a Run, as `kitman run wait` does, until it needs attention (an open Question) or settles; `until: "finished"` ignores Questions. Returns `{ reason, run, questions }` with reason question, completed, failed, stopped, or timeout once `timeoutSeconds` passes. Use it instead of looping `runs.wait` in `execute`.',
      inputSchema: adapt(WaitRunInputSchema),
      outputSchema: adapt(ToolOutputSchema),
      annotations: { readOnlyHint: true, idempotentHint: true }
    },
    (args, context) =>
      runMcpEffect(
        Effect.gen(function* () {
          if (waitOnce === undefined)
            return yield* new McpToolInputError({ message: 'wait_run requires a Kitman API connection.' })

          return formatMcpToolSuccess('wait_run', yield* waitRun(waitOnce, yield* waitInput(args), context))
        }).pipe(Effect.catch(error => Effect.succeed<CallToolResult>(formatMcpToolError(error))))
      )
  )
}

type WaitInput = { readonly runId: string; readonly until: RunWaitUntil; readonly timeoutMillis: number }

const waitRun = (waitOnce: RunWaiter, input: WaitInput, context: CodeModeToolCallContext | undefined) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + input.timeoutMillis
    const progressToken = context?.mcpReq?._meta?.progressToken
    let rounds = 0

    while (true) {
      const remainingMillis = Math.max(0, deadline - (yield* Clock.currentTimeMillis))

      const waited = yield* waitOnce({
        runId: input.runId,
        until: input.until,
        timeoutSeconds: Math.min(RunWaitMaxSeconds, remainingMillis / 1_000)
      })

      rounds += 1

      if (reasonOf(waited) !== 'timeout') return waited

      if ((yield* Clock.currentTimeMillis) >= deadline || context?.mcpReq?.signal.aborted === true) return waited

      // Progress lets a client that resets its timeout on progress keep the call open.
      if (progressToken !== undefined && context?.mcpReq !== undefined)
        yield* Effect.promise(() =>
          context.mcpReq.notify({
            method: 'notifications/progress',
            params: { progressToken, progress: rounds, message: `Run ${input.runId} is ${runStatusOf(waited)}` }
          })
        )
    }
  })

const waitInput = (args: OperationArguments) =>
  Effect.gen(function* () {
    const { run, until = 'attention', timeoutSeconds } = args

    if (!RuntimeType.isString(run) || run.length === 0)
      return yield* new McpToolInputError({ message: 'run is required.' })

    if (!RuntimeType.isOneOf(RunWaitUntils, until))
      return yield* new McpToolInputError({ message: `until must be ${RunWaitUntils.join(' or ')}.` })

    if (timeoutSeconds !== undefined && (!RuntimeType.isNumber(timeoutSeconds) || timeoutSeconds < 0))
      return yield* new McpToolInputError({ message: 'timeoutSeconds must be a number of seconds, 0 or more.' })

    return {
      runId: run,
      until,
      timeoutMillis: timeoutSeconds === undefined ? Number.POSITIVE_INFINITY : timeoutSeconds * 1_000
    } satisfies WaitInput
  })

const reasonOf = (waited: JsonValue) => (RuntimeType.isJsonObject(waited) ? waited.reason : undefined)

const runStatusOf = (waited: JsonValue) => {
  const run = RuntimeType.isJsonObject(waited) ? waited.run : undefined

  return RuntimeType.isJsonObject(run) && RuntimeType.isString(run.status) ? run.status : 'still running'
}

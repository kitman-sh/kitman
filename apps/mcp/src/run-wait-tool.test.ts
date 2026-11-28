import { describe, expect, it } from '@effect/vitest'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import { TestFailure } from '@kitman/core/test-failure'
import { registerKitmanCodeModeTools, type ToolRegistrar } from './server'

type Handler = Parameters<ToolRegistrar['registerTool']>[2]

const run = { id: 'run-1', status: 'running' }

const question = { id: 'question-1', stepKey: 'plan', status: 'open', prompt: 'Which?' }

const openSignal = new AbortController().signal

/** The wait_run tool over a dispatcher that answers each `runs.wait` with the next of `reasons`. */
function waitRunTool(reasons: readonly string[]) {
  const calls: JsonObject[] = []
  let handler: Handler | undefined

  const server: ToolRegistrar = {
    registerTool: (name, _options, registered) => {
      if (name === 'wait_run') handler = registered
    }
  }

  registerKitmanCodeModeTools(server, {
    adaptJsonSchema: schema => schema,
    dispatchOperation: (operationName, args) =>
      Effect.sync((): JsonValue => {
        if (operationName !== 'waitRun') throw new Error(`Unexpected operation ${operationName}`)
        calls.push(args)
        const reason = reasons[Math.min(calls.length, reasons.length) - 1] ?? 'timeout'

        return { reason, run, questions: reason === 'question' ? [question] : [] }
      })
  })

  if (handler === undefined) throw new Error('wait_run is not registered')
  const registered = handler

  return {
    calls,
    call: (args: JsonObject, context?: Parameters<Handler>[1]) =>
      Effect.promise((): Promise<CallToolResult> => registered(args, context))
  }
}

describe('wait_run', () => {
  it.effect('keeps waiting through Kitman’s short waits and returns once, when the Run needs attention', () =>
    Effect.gen(function* () {
      const tool = waitRunTool(['timeout', 'timeout', 'question'])

      const result = yield* tool.call({ run: 'run-1' })

      expect(result.isError).toBeUndefined()
      expect(result.structuredContent).toEqual({ reason: 'question', run, questions: [question] })
      expect(tool.calls).toEqual([
        { runId: 'run-1', options: { until: 'attention', timeoutSeconds: 8 } },
        { runId: 'run-1', options: { until: 'attention', timeoutSeconds: 8 } },
        { runId: 'run-1', options: { until: 'attention', timeoutSeconds: 8 } }
      ])
    })
  )

  it.effect('waits until the Run settles when asked for finished', () =>
    Effect.gen(function* () {
      const tool = waitRunTool(['timeout', 'completed'])

      const result = yield* tool.call({ run: 'run-1', until: 'finished' })

      expect(result.structuredContent).toMatchObject({ reason: 'completed' })
      expect(tool.calls.map(call => call.options)).toEqual([
        { until: 'finished', timeoutSeconds: 8 },
        { until: 'finished', timeoutSeconds: 8 }
      ])
    })
  )

  it.effect('returns at once, after a wait of no time, when timeoutSeconds is 0', () =>
    Effect.gen(function* () {
      const tool = waitRunTool(['timeout'])

      const result = yield* tool.call({ run: 'run-1', timeoutSeconds: 0 })

      expect(result.structuredContent).toMatchObject({ reason: 'timeout' })
      expect(tool.calls).toEqual([{ runId: 'run-1', options: { until: 'attention', timeoutSeconds: 0 } }])
    })
  )

  it.live('bounds each short wait by what is left of timeoutSeconds', () =>
    Effect.gen(function* () {
      const waits: number[] = []
      let handler: Handler | undefined

      registerKitmanCodeModeTools(
        {
          registerTool: (name, _options, registered) => {
            if (name === 'wait_run') handler = registered
          }
        },
        {
          adaptJsonSchema: schema => schema,
          waitRun: request =>
            Effect.sleep(`${request.timeoutSeconds * 1_000} millis`).pipe(
              Effect.andThen(Effect.sync(() => waits.push(request.timeoutSeconds))),
              Effect.as({ reason: 'timeout', run, questions: [] })
            )
        }
      )

      const registered = handler

      if (registered === undefined) return yield* new TestFailure({ message: 'wait_run is not registered' })
      const startedAt = yield* Clock.currentTimeMillis

      const result = yield* Effect.promise(() => registered({ run: 'run-1', timeoutSeconds: 0.3 }))

      expect(result.structuredContent).toMatchObject({ reason: 'timeout' })
      expect((yield* Clock.currentTimeMillis) - startedAt).toBeLessThan(1_000)
      expect(waits[0]).toBeLessThanOrEqual(0.3)
      expect(waits.reduce((total, seconds) => total + seconds, 0)).toBeLessThanOrEqual(0.3)
    })
  )

  it.effect('reports progress after each short wait to a client that asked for it', () =>
    Effect.gen(function* () {
      const tool = waitRunTool(['timeout', 'timeout', 'failed'])
      const notifications: unknown[] = []

      yield* tool.call(
        { run: 'run-1' },
        {
          mcpReq: {
            _meta: { progressToken: 'token-1' },
            signal: openSignal,
            notify: notification => Promise.resolve(void notifications.push(notification))
          }
        }
      )

      expect(notifications).toEqual([
        {
          method: 'notifications/progress',
          params: { progressToken: 'token-1', progress: 1, message: 'Run run-1 is running' }
        },
        {
          method: 'notifications/progress',
          params: { progressToken: 'token-1', progress: 2, message: 'Run run-1 is running' }
        }
      ])
    })
  )

  it.effect('stops waiting when the client cancels the call', () =>
    Effect.gen(function* () {
      const tool = waitRunTool(['timeout'])

      const result = yield* tool.call(
        { run: 'run-1' },
        { mcpReq: { signal: AbortSignal.abort(), notify: () => Promise.resolve() } }
      )

      expect(result.structuredContent).toMatchObject({ reason: 'timeout' })
      expect(tool.calls).toHaveLength(1)
    })
  )

  it.effect('refuses an until other than attention or finished', () =>
    Effect.gen(function* () {
      const tool = waitRunTool(['completed'])

      const result = yield* tool.call({ run: 'run-1', until: 'forever' })

      expect(result.isError).toBe(true)
      expect(tool.calls).toHaveLength(0)
    })
  )
})

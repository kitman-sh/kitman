import { decodeJsonStringOption } from '@kitman/core/json'
import { isJsonObject } from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import type { KitmanMcpLaunch } from './agent-step-attempt'

export class KitmanMcpUnreachable extends Data.TaggedError('KitmanMcpUnreachable')<{ readonly message: string }> {}

const handshake = [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kitman-runner', version: '1' } }
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'step_brief', arguments: {} } }
]
  .map(message => `${JSON.stringify(message)}\n`)
  .join('')

/**
 * Starts the Kitman MCP server the harness will start, with the harness's environment, and reads the brief
 * through it: the agent can then reach Kitman MCP and use its StepAttempt credential.
 */
export const kitmanMcpPreflight = (mcp: KitmanMcpLaunch) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const server = yield* spawner.spawn(
      ChildProcess.make(mcp.command, [...mcp.args], {
        extendEnv: true,
        env: mcp.env,
        stdin: { stream: Stream.make(new TextEncoder().encode(handshake)), endOnDone: false },
        stderr: 'ignore'
      })
    )

    const reply = yield* server.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.map(line => Option.getOrUndefined(decodeJsonStringOption(line))),
      Stream.filter(message => isJsonObject(message) && message.id === 2),
      Stream.runHead
    )

    const result = Option.isSome(reply) && isJsonObject(reply.value) ? reply.value.result : undefined

    if (!isJsonObject(result) || result.isError === true)
      return yield* new KitmanMcpUnreachable({ message: 'Kitman MCP did not return the StepAttempt brief' })
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: '20 seconds',
      orElse: () => Effect.fail(new KitmanMcpUnreachable({ message: 'Kitman MCP did not answer in time' }))
    }),
    Effect.mapError(error =>
      error instanceof KitmanMcpUnreachable ? error : new KitmanMcpUnreachable({ message: error.message })
    )
  )

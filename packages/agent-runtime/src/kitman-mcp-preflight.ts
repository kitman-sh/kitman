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

const perStepEnvKeys = new Set([
  'KITMAN_STEP_CREDENTIAL',
  'KITMAN_STEP_WORKSPACE',
  'KITMAN_STEP_LOG_DIR',
  'KITMAN_STEP_SKILLS_DIR',
  'KITMAN_STEP_FITTING_SKILLS',
  'KITMAN_STEP_QUESTION_ID',
  'KITMAN_STEP_REPLY_MESSAGE_ID'
])

const isPerStepSecretKey = (key: string) => perStepEnvKeys.has(key) || /(?:TOKEN|SECRET|CREDENTIAL)$/iu.test(key)

const verifiedPreflights = new Set<string>()

/** Cache key for a Kitman MCP binary preflight: command, args, and non-secret/non-step env entries. */
export const kitmanMcpPreflightCacheKey = (mcp: KitmanMcpLaunch) => {
  const stableEnv = Object.entries(mcp.env)
    .filter(([key]) => !isPerStepSecretKey(key))
    .toSorted(([a], [b]) => a.localeCompare(b))

  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update(JSON.stringify({ command: mcp.command, args: mcp.args, env: stableEnv }))

  return hasher.digest('hex')
}

/** Clears the in-process cache of verified Kitman MCP binary preflights. */
export const resetKitmanMcpPreflightCache = () => {
  verifiedPreflights.clear()
}

/**
 * Starts the Kitman MCP server the harness will start, with the harness's environment, and reads the brief
 * through it: the agent can then reach Kitman MCP and use its StepAttempt credential.
 * Successful binary preflights are cached in-process per `(command, args, stable env hash)` so subsequent Steps in the
 * same Runner process do not spawn a fresh MCP server subprocess before launch.
 */
export const kitmanMcpPreflight = (mcp: KitmanMcpLaunch, options?: { readonly cache?: boolean }) =>
  Effect.gen(function* () {
    const useCache = options?.cache !== false
    const key = useCache ? kitmanMcpPreflightCacheKey(mcp) : undefined

    if (key !== undefined && verifiedPreflights.has(key)) return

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

    if (key !== undefined) verifiedPreflights.add(key)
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

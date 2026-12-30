import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { beforeEach, describe, expect, it } from '@effect/vitest'
import { kitmanMcpPreflight, kitmanMcpPreflightCacheKey, resetKitmanMcpPreflightCache } from './kitman-mcp-preflight'

/** A stdio MCP server that answers the brief only for the expected StepAttempt credential. */
const fakeServer = `
let buffered = ''
process.stdin.on('data', chunk => {
  buffered += chunk
  const lines = buffered.split('\\n')
  buffered = lines.pop()
  for (const line of lines) {
    const message = JSON.parse(line)
    if (message.id === 1) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } }) + '\\n')
    if (message.id === 2) {
      const ok = process.env.KITMAN_STEP_CREDENTIAL === 'ksa1.good'
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { isError: !ok, content: [] } }) + '\\n')
    }
  }
})
`

const preflight = (credential: string, command = 'bun', extraEnv: Readonly<Record<string, string>> = {}) =>
  Effect.exit(
    kitmanMcpPreflight({
      command,
      args: ['-e', fakeServer],
      env: { KITMAN_STEP_CREDENTIAL: credential, ...extraEnv }
    })
  ).pipe(Effect.provide(BunServices.layer))

describe('kitmanMcpPreflight', () => {
  beforeEach(() => {
    resetKitmanMcpPreflightCache()
  })

  it.live('passes when the harness MCP command returns the brief', () =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* preflight('ksa1.good'))).toBe(true)
    })
  )

  it.live('fails when Kitman MCP refuses the brief', () =>
    Effect.gen(function* () {
      expect(Exit.isFailure(yield* preflight('ksa1.wrong'))).toBe(true)
    })
  )

  it.live('fails when the MCP command cannot start', () =>
    Effect.gen(function* () {
      expect(Exit.isFailure(yield* preflight('ksa1.good', 'kitman-command-that-does-not-exist'))).toBe(true)
    })
  )

  it.live('caches successful binary preflights across per-step token/workspace changes without caching failures', () =>
    Effect.gen(function* () {
      // Failed preflight must not be cached.
      expect(Exit.isFailure(yield* preflight('ksa1.wrong', 'bun', { KITMAN_API_URL: 'https://api.test' }))).toBe(true)

      // Successful preflight populates cache.
      expect(
        Exit.isSuccess(
          yield* preflight('ksa1.good', 'bun', {
            KITMAN_API_URL: 'https://api.test',
            KITMAN_STEP_WORKSPACE: '/tmp/ws-1',
            KITMAN_STEP_LOG_DIR: '/tmp/log-1'
          })
        )
      ).toBe(true)

      // Subsequent call with different per-step token/workspace/log dir hits the cache.
      expect(
        Exit.isSuccess(
          yield* preflight('ksa1.other', 'bun', {
            KITMAN_API_URL: 'https://api.test',
            KITMAN_STEP_WORKSPACE: '/tmp/ws-2',
            KITMAN_STEP_LOG_DIR: '/tmp/log-2'
          })
        )
      ).toBe(true)

      // Different stable env (e.g. KITMAN_API_URL) produces a distinct cache key and misses cache.
      expect(
        kitmanMcpPreflightCacheKey({
          command: 'bun',
          args: ['-e', fakeServer],
          env: { KITMAN_API_URL: 'https://api.test', KITMAN_STEP_CREDENTIAL: 'a' }
        })
      ).toBe(
        kitmanMcpPreflightCacheKey({
          command: 'bun',
          args: ['-e', fakeServer],
          env: { KITMAN_API_URL: 'https://api.test', KITMAN_STEP_CREDENTIAL: 'b', KITMAN_STEP_WORKSPACE: '/tmp/x' }
        })
      )
      expect(Exit.isFailure(yield* preflight('ksa1.wrong', 'bun', { KITMAN_API_URL: 'https://other.test' }))).toBe(true)
    })
  )
})

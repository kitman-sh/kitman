import { describe, expect, it, vi } from '@effect/vitest'
import type { Transport } from '@modelcontextprotocol/server'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { McpLiveBridgeError } from './live-bridge'
import { McpPlatformLive } from './platform'

function fakeTransport(): Transport {
  return { start: () => Promise.resolve(), send: () => Promise.resolve(), close: () => Promise.resolve() }
}

function capturedStderr() {
  const writes: string[] = []

  return { writes, stderr: { write: (chunk: string) => void writes.push(chunk) } }
}

describe('MCP package entrypoint', () => {
  it.effect('can be imported without starting stdio or writing stdout', () =>
    Effect.gen(function* () {
      const log = vi.spyOn(console, 'log')
      const mod = yield* Effect.promise(() => import('./index'))

      expect(mod.mcpPackageName).toBe('@kitman/mcp')
      expect(log).not.toHaveBeenCalled()
      log.mockRestore()
    })
  )

  it.effect('normalizes startup config without reading credentials at import time', () =>
    Effect.gen(function* () {
      const { createMcpStartupConfig } = yield* Effect.promise(() => import('./index'))

      expect(
        createMcpStartupConfig({
          apiUrl: 'https://api.kitman.test/',
          credentialName: 'OpenCode',
          workspaceId: 'ws-1',
          teamId: 'team-1'
        })
      ).toEqual({
        apiUrl: 'https://api.kitman.test',
        credentialName: 'OpenCode',
        workspaceId: 'ws-1',
        teamId: 'team-1'
      })
    })
  )

  it.effect('starts the MCP server only when explicitly called and writes diagnostics to stderr', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const log = vi.spyOn(console, 'log')
      const { writes, stderr } = capturedStderr()
      const transport = fakeTransport()
      let connectedTransport: Transport | undefined
      let closeCount = 0

      const handle = yield* startMcpServer(testConfig(), {
        startLiveBridge: false,
        server: {
          connect: connected => Effect.sync(() => void (connectedTransport = connected)),
          close: Effect.sync(() => void (closeCount += 1))
        },
        transport,
        stderr
      })

      expect(connectedTransport).toBe(transport)
      expect(log).not.toHaveBeenCalled()
      expect(writes.join('')).toContain('Kitman MCP server running on stdio')

      yield* handle.close
      expect(closeCount).toBe(1)
      log.mockRestore()
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('closes the MCP server cleanly on SIGINT', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      let closeCount = 0
      let exitCode: number | undefined
      let sigintHandler: (() => Promise<void>) | undefined

      yield* startMcpServer(testConfig(), {
        startLiveBridge: false,
        server: { connect: () => Effect.void, close: Effect.sync(() => void (closeCount += 1)) },
        transport: fakeTransport(),
        signals: {
          on: (_event, handler) => {
            sigintHandler = handler
          },
          off: (_event, handler) => {
            if (sigintHandler === handler) sigintHandler = undefined
          }
        },
        stderr: capturedStderr().stderr,
        exit: code => {
          exitCode = code
        }
      })

      yield* Effect.promise(() => sigintHandler?.() ?? Promise.resolve())

      expect(closeCount).toBe(1)
      expect(exitCode).toBe(0)
      expect(sigintHandler).toBeUndefined()
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('opens and closes the live bridge around stdio server lifetime', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const { writes, stderr } = capturedStderr()
      const liveApiUrls: string[] = []
      let liveCloseCount = 0
      let serverCloseCount = 0

      const handle = yield* startMcpServer(testConfig(), {
        startLiveBridge: config =>
          Effect.sync(() => {
            liveApiUrls.push(config.apiUrl)

            return {
              state: () => 'caught_up' as const,
              subscribeTeam: () => Effect.void,
              close: Effect.sync(() => void (liveCloseCount += 1))
            }
          }),
        server: { connect: () => Effect.void, close: Effect.sync(() => void (serverCloseCount += 1)) },
        transport: fakeTransport(),
        stderr
      })

      expect(liveApiUrls).toEqual([testConfig().apiUrl])
      expect(writes.join('')).toContain('Kitman MCP live bridge connected')
      expect(writes.join('')).toContain('Kitman MCP server running on stdio')

      yield* handle.close
      expect(liveCloseCount).toBe(1)
      expect(serverCloseCount).toBe(1)
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('closes the live bridge when the client closes its end, so the process can exit', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const transport = fakeTransport()
      let liveCloseCount = 0

      yield* startMcpServer(testConfig(), {
        startLiveBridge: () =>
          Effect.succeed({
            state: () => 'caught_up' as const,
            subscribeTeam: () => Effect.void,
            close: Effect.sync(() => void (liveCloseCount += 1))
          }),
        server: { connect: () => Effect.void, close: Effect.void },
        transport,
        stderr: capturedStderr().stderr
      })

      transport.onclose?.()
      yield* Effect.yieldNow

      expect(liveCloseCount).toBe(1)
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('continues without live bridge when live startup fails and live is optional', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const { writes, stderr } = capturedStderr()
      let connected = false

      const handle = yield* startMcpServer(testConfig(), {
        startLiveBridge: () => Effect.fail(new McpLiveBridgeError({ message: 'live unavailable' })),
        server: { connect: () => Effect.sync(() => void (connected = true)), close: Effect.void },
        transport: fakeTransport(),
        stderr
      })

      expect(connected).toBe(true)
      expect(writes.join('')).toContain('continuing without live updates: live unavailable')
      yield* handle.close
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.live('continues without live bridge when optional live startup stalls', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const { writes, stderr } = capturedStderr()
      let connected = false

      const handle = yield* startMcpServer(testConfig(), {
        liveStartupTimeoutMs: 1,
        startLiveBridge: () => Effect.never,
        server: { connect: () => Effect.sync(() => void (connected = true)), close: Effect.void },
        transport: fakeTransport(),
        stderr
      })

      expect(connected).toBe(true)
      expect(writes.join('')).toContain('Live bridge startup timed out after 1ms')
      yield* handle.close
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('serves the client while an optional live bridge is still starting', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const bridgeReady = yield* Deferred.make<void>()
      let connected = false
      let liveCloseCount = 0

      const starting = yield* Effect.forkChild(
        startMcpServer(testConfig(), {
          startLiveBridge: () =>
            Effect.as(Deferred.await(bridgeReady), {
              state: () => 'caught_up' as const,
              subscribeTeam: () => Effect.void,
              close: Effect.sync(() => void (liveCloseCount += 1))
            }),
          server: { connect: () => Effect.sync(() => void (connected = true)), close: Effect.void },
          transport: fakeTransport(),
          stderr: capturedStderr().stderr
        })
      )

      yield* Effect.yieldNow
      expect(connected).toBe(true)

      yield* Deferred.succeed(bridgeReady, undefined)
      yield* (yield* Fiber.join(starting)).close
      expect(liveCloseCount).toBe(1)
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('closes a live bridge that finishes starting after the client has gone', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      const bridgeReady = yield* Deferred.make<void>()
      const transport = fakeTransport()
      let liveCloseCount = 0

      const starting = yield* Effect.forkChild(
        startMcpServer(testConfig(), {
          startLiveBridge: () =>
            Effect.as(Deferred.await(bridgeReady), {
              state: () => 'caught_up' as const,
              subscribeTeam: () => Effect.void,
              close: Effect.sync(() => void (liveCloseCount += 1))
            }),
          server: { connect: () => Effect.void, close: Effect.void },
          transport,
          stderr: capturedStderr().stderr
        })
      )

      yield* Effect.yieldNow
      transport.onclose?.()
      yield* Effect.yieldNow
      yield* Deferred.succeed(bridgeReady, undefined)
      yield* Fiber.join(starting)

      expect(liveCloseCount).toBe(1)
    }).pipe(Effect.provide(McpPlatformLive))
  )

  it.effect('fails startup when live bridge is required but unavailable', () =>
    Effect.gen(function* () {
      const { startMcpServer } = yield* Effect.promise(() => import('./index'))
      let connected = false

      const error = yield* Effect.flip(
        startMcpServer(testConfig(), {
          liveRequired: true,
          startLiveBridge: () => Effect.fail(new McpLiveBridgeError({ message: 'live unavailable' })),
          server: { connect: () => Effect.sync(() => void (connected = true)), close: Effect.void },
          transport: fakeTransport(),
          stderr: capturedStderr().stderr
        })
      )

      expect(error.message).toContain('live unavailable')
      expect(connected).toBe(false)
    }).pipe(Effect.provide(McpPlatformLive))
  )
})

function testConfig() {
  return {
    apiUrl: 'https://api.kitman.test',
    credentialName: 'OpenCode',
    workspaceId: 'ws-2',
    teamId: 'team-1',
    credential: {
      agentId: 'agent-1',
      hostId: 'host-1',
      privateKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key', d: 'private-key' },
      publicKeyJwk: { kty: 'OKP', crv: 'Ed25519', x: 'public-key' },
      workspaceId: 'ws-2',
      teamId: 'team-1'
    }
  }
}

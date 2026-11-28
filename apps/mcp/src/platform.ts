import * as BunCrypto from '@effect/platform-bun/BunCrypto'
import * as BunFileSystem from '@effect/platform-bun/BunFileSystem'
import * as BunPath from '@effect/platform-bun/BunPath'
import type * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import type * as Path from 'effect/Path'

export type McpPlatform = SecureRandom.SecureRandom | FileSystem.FileSystem | Path.Path

export const McpPlatformLive = Layer.mergeAll(BunCrypto.layerSecureRandom, BunFileSystem.layer, BunPath.layer)

/** Run an MCP effect where a Promise API calls in: MCP SDK handlers, fetch adapters, process entrypoints. */
export function runMcpEffect<A, E>(effect: Effect.Effect<A, E, McpPlatform>): Promise<A> {
  return Effect.runPromise(Effect.provide(effect, McpPlatformLive))
}

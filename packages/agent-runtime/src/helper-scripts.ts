import * as BunFileSystem from '@effect/platform-bun/BunFileSystem'
import * as BunPath from '@effect/platform-bun/BunPath'
import { embeddedFile, extractEmbeddedFile } from '@kitman/core/embedded-files'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { fileURLToPath } from 'node:url'
import { compiled, kitmanCacheDirectory } from './srt-sandbox'

/**
 * The scripts Kitman mounts into a helper container, runs in srt or an Environment, or runs as a process; none needs a
 * package.
 */
export type HelperScript =
  | 'egress-proxy.ts'
  | 'tcp-forwarder.ts'
  | 'half-close-relay.ts'
  | 'unresolved-dependencies.ts'
  | 'jsonc.ts'
  | 'surface-hook.ts'

/**
 * A real file with the helper script's source. A compiled Runner embeds an extensionless copy (see
 * scripts/compile-kitman.ts) in its own filesystem, which no container or sandbox can read, so it is written once to
 * Kitman's cache.
 */
export const helperScriptPath = (name: HelperScript) =>
  Effect.gen(function* () {
    if (!compiled) return fileURLToPath(import.meta.resolve(`./${name}`))
    const path = yield* Path.Path
    const file = embeddedFile(Bun.embeddedFiles, name.replace(/\.ts$/, ''))

    if (file === undefined) return yield* Effect.die(new Error(`This Runner was compiled without ${name}`))

    return yield* extractEmbeddedFile(path.join(yield* kitmanCacheDirectory, 'helper-scripts'), file, name)
  }).pipe(Effect.orDie, Effect.provide(Layer.mergeAll(BunFileSystem.layer, BunPath.layer)))

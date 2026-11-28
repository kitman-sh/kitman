import { digestSha256 } from '@kitman/core/crypto'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Random from 'effect/Random'

export class BundleRefused extends Data.TaggedError('BundleRefused')<{
  readonly digest: string
  readonly reason: string
}> {
  override get message() {
    return `Loop bundle ${this.digest} refused: ${this.reason}`
  }
}

export const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

export type KitmanBundles = {
  /** The cached file of a bundle, fetched from Kitman the first time and checked against its digest every time. */
  readonly file: (digest: string) => Effect.Effect<string, BundleRefused>
}

/** Loop bundles fetched from Kitman by digest and cached; a bundle whose bytes do not hash to its digest is refused. */
export const kitmanBundles = (input: {
  readonly fetch: (digest: string) => Effect.Effect<string, Error>
  readonly cacheDir: string
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const fileOf = (digest: string) => path.join(input.cacheDir, `${digest}.js`)
    const refused = (digest: string, reason: string) => new BundleRefused({ digest, reason })

    const verified = (digest: string, bytes: Uint8Array) =>
      sha256(bytes) === digest ? Effect.void : Effect.fail(refused(digest, 'its content does not match its digest'))

    // Written beside it and renamed into place, so a Step reading the cache never sees part of a bundle.
    const write = (digest: string, bytes: Uint8Array) =>
      Effect.gen(function* () {
        const written = `${fileOf(digest)}.${yield* Random.nextInt}.partial`

        yield* fs.makeDirectory(input.cacheDir, { recursive: true })
        yield* fs.writeFile(written, bytes)
        yield* fs.rename(written, fileOf(digest))
      }).pipe(Effect.mapError(error => refused(digest, `not cached: ${error.message}`)))

    const file = (digest: string) =>
      Effect.gen(function* () {
        const cached = yield* fs.readFile(fileOf(digest)).pipe(Effect.option)

        // A cached file that is not the bundle is fetched again.
        if (Option.isSome(cached) && sha256(cached.value) === digest) return fileOf(digest)

        const fetched = yield* input
          .fetch(digest)
          .pipe(Effect.mapError(error => refused(digest, `not fetched: ${error.message}`)))

        const bytes = new TextEncoder().encode(fetched)

        yield* verified(digest, bytes)
        yield* write(digest, bytes)

        return fileOf(digest)
      })

    return {
      file
    } satisfies KitmanBundles
  })

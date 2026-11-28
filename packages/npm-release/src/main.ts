import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'
import { PackFailed, packPublicPackages } from './pack'

/** `bun src/main.ts <version> <out>`: packs the public npm packages for the release pipeline to publish. */
Effect.gen(function* () {
  const [version, out] = process.argv.slice(2)

  if (version === undefined || out === undefined)
    return yield* new PackFailed({ reason: 'usage: bun src/main.ts <version> <out directory>' })
  const path = yield* Path.Path

  const tarballs = yield* packPublicPackages({
    root: path.resolve(import.meta.dir, '../../..'),
    version,
    out: path.resolve(out)
  })

  for (const tarball of tarballs.values()) yield* Console.log(tarball)
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)

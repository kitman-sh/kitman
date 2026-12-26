import { vi } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'

const oid = `abcd${'0'.repeat(60)}`

/** Where a repository has the object of `withLfsObject`, from its `.git`. */
export const lfsObject = `lfs/objects/ab/cd/${oid}`

/** Runs `effect` with a stand-in for the Runner's Git LFS, whose clone holds one object of a checkout and lacks another. */
export const withLfsObject = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-lfs-' })

    yield* fs.writeFileString(
      `${bin}/git-lfs`,
      `#!/bin/sh
cd "$(git rev-parse --git-common-dir)" && mkdir -p lfs/objects/ab/cd && printf large >${lfsObject}
echo "${oid} * large.bin"
echo "${'1'.repeat(64)} - missing.bin"
`
    )
    yield* fs.chmod(`${bin}/git-lfs`, 0o755)
    const path = yield* Config.String('PATH')
    vi.stubEnv('PATH', `${bin}:${path}`)

    return yield* effect.pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
  })

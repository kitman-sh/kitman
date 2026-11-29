import { tmpdir } from 'node:os'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { runScript } from './script'
import { forgetVanishedDependencies } from './vitest-dependencies'

// Vitest keys its cache by the SHA-1 of the test name, and vitest.config.ts sets none.
const cacheKey = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(yield* path.fromFileUrl(new URL('..', import.meta.url)))
  const temporaryDirectory = path.resolve(tmpdir())

  const temporaryDirectories = [
    temporaryDirectory,
    yield* fs.realPath(temporaryDirectory).pipe(Effect.orElseSucceed(() => temporaryDirectory))
  ]

  yield* forgetVanishedDependencies(path.join(root, 'node_modules/.vite/vitest', cacheKey, 'dependencies.json'), {
    root,
    temporaryDirectories
  })
})

runScript(program)

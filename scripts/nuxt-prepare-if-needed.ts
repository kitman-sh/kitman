// Skips `nuxt prepare` when `.nuxt/tsconfig.json` and its siblings exist and are newer than
// `nuxt.config.ts`, `package.json`, and every file or directory under `app/` (and `server/` if present).
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runScript } from './script'

const generatedFiles = [
  '.nuxt/tsconfig.json',
  '.nuxt/tsconfig.app.json',
  '.nuxt/tsconfig.server.json',
  '.nuxt/tsconfig.shared.json',
  '.nuxt/tsconfig.node.json'
]

const mtimeMs = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const info = yield* fs.stat(file)

    return Option.match(info.mtime, {
      onNone: () => undefined,
      onSome: date => date.getTime()
    })
  })

const newestInTree = (dir: string): Effect.Effect<number | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    let newest = yield* mtimeMs(dir)

    if (newest === undefined) return undefined

    for (const entry of yield* fs.readDirectory(dir)) {
      const full = path.join(dir, entry)
      const info = yield* fs.stat(full)
      const mtime = info.type === 'Directory' ? yield* newestInTree(full) : yield* mtimeMs(full)

      if (mtime === undefined) return undefined

      if (mtime > newest) newest = mtime
    }

    return newest
  }).pipe(Effect.orElseSucceed(() => undefined))

const isFresh = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  let oldestGenerated = Number.POSITIVE_INFINITY

  for (const file of generatedFiles) {
    const mtime = yield* mtimeMs(file)

    if (mtime === undefined) return false

    if (mtime < oldestGenerated) oldestGenerated = mtime
  }

  const configMtime = yield* mtimeMs('nuxt.config.ts')
  const pkgMtime = yield* mtimeMs('package.json')
  const appMtime = yield* newestInTree('app')

  if (configMtime === undefined || pkgMtime === undefined || appMtime === undefined) return false

  if (configMtime > oldestGenerated || pkgMtime > oldestGenerated || appMtime > oldestGenerated) return false

  if (yield* fs.exists('server')) {
    const serverMtime = yield* newestInTree('server')

    if (serverMtime === undefined || serverMtime > oldestGenerated) return false
  }

  return true
}).pipe(Effect.orElseSucceed(() => false))

const main = Effect.gen(function* () {
  if (yield* isFresh) return

  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const nuxt = (yield* fs.exists('node_modules/.bin/nuxt')) ? 'node_modules/.bin/nuxt' : 'nuxt'

  const child = yield* spawner.spawn(
    ChildProcess.make(nuxt, ['prepare'], { stdin: 'inherit', stdout: 'inherit', stderr: 'inherit', detached: false })
  )

  const exitCode = yield* child.exitCode

  yield* Effect.sync(() => (process.exitCode = exitCode))
}).pipe(Effect.scoped)

runScript(main)

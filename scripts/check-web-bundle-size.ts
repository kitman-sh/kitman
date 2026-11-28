import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { runScript, ScriptError } from './script'

const maximumBytes = 500_000

/** A Shiki grammar the diff view loads only when it shows a file in that language, so no page pays for it up front. */
const shikiGrammar = /^(?:import\{[^}]*\}from"[^"]+";)*var \w+=\[?Object\.freeze\(JSON\.parse\([`'"]\{"displayName":/u

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('..', import.meta.url))
  const clientDirectory = path.join(root, 'apps/web/.output/public/_nuxt')

  const javascriptFiles = (yield* fs.readDirectory(clientDirectory, { recursive: true })).filter(file =>
    file.endsWith('.js')
  )

  const read = yield* Effect.forEach(javascriptFiles, file =>
    Effect.map(fs.readFileString(path.join(clientDirectory, file)), source => ({
      path: path.relative(root, path.join(clientDirectory, file)),
      bytes: new TextEncoder().encode(source).byteLength,
      grammar: shikiGrammar.test(source.slice(0, 2_000))
    }))
  )

  const files = read.filter(file => !file.grammar)

  const largest = files.toSorted((left, right) => right.bytes - left.bytes)[0]

  if (largest === undefined)
    return yield* new ScriptError({ message: `No client JavaScript files found in ${clientDirectory}` })

  const oversized = files.filter(file => file.bytes > maximumBytes)

  if (oversized.length > 0)
    return yield* new ScriptError({
      message: oversized.map(file => `${file.path}: ${file.bytes} bytes (limit ${maximumBytes})`).join('\n')
    })

  yield* Console.log(`Web client bundle size OK: ${largest.path}: ${largest.bytes} bytes (limit ${maximumBytes})`)
})

runScript(program)

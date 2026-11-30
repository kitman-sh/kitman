import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { readSdkSteps, sdkStepsModule } from '../src/build/outline/sdk-steps'

/** Writes the Steps the SDK defines into the reader, so a Kit built against the bundled SDK reads them too. */
Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.resolve(import.meta.dirname, '../src/loop')
  const out = path.resolve(import.meta.dirname, '../src/build/outline/sdk-steps.generated.ts')
  const sources: Record<string, string> = {}

  for (const file of (yield* fs.readDirectory(directory)).toSorted())
    if (file.endsWith('.ts') && !file.endsWith('.test.ts'))
      sources[file] = yield* fs.readFileString(path.join(directory, file))

  yield* fs.writeFileString(out, sdkStepsModule(readSdkSteps(sources)))
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)

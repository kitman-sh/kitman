// Fetches the pinned Engine's archive once for all the jobs of a CI run that start real VMs, which find it where
// `installKeptEngine` looks. Only an archive with the pinned hash is kept.
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { downloadNeededArchive } from '@kitman/agent-runtime/environment/pinned-archive'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { keptEngineArchive } from './engine-downloads.test-support'
import { CliError } from './errors'

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const archive = (yield* EngineRelease).archives[process.arch]

  if (archive === undefined) return yield* new CliError({ message: `No Engine for ${process.arch}` })

  const kept = yield* keptEngineArchive
  const bytes = yield* downloadNeededArchive(archive)

  yield* fs.makeDirectory(path.dirname(kept), { recursive: true })
  yield* fs.writeFile(kept, bytes)
}).pipe(Effect.provide(BunServices.layer), BunRuntime.runMain)

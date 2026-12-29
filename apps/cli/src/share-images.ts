// Prepares, in the directory it is given, what the real-VM tests share. CI runs it before them, so that their own time is
// that of the tests, and gives them the directory as KITMAN_TEST_SHARED_IMAGES.
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { egressService, engineService } from './engine-service.test-support'
import { CliError } from './errors'
import { sharedKitmanImage } from './shared-images.test-support'

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const shared = process.argv[2]

  if (shared === undefined) return yield* new CliError({ message: 'usage: bun src/share-images.ts <directory>' })
  yield* fs.makeDirectory(shared, { recursive: true })

  const { files, runnerId } = yield* engineService()
  const { control } = yield* egressService(runnerId)

  yield* Effect.flatMap(Effect.service(Engine), engine => sharedKitmanImage(shared, files, engine)).pipe(
    Effect.provide(engineLayer(files.socket, control))
  )
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain)

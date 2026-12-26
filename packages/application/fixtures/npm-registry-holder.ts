import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fakeNpmRegistry } from '../src/fake-npm-registry.test-support'

/**
 * Stands in for a test process: starts the npm registry fixture and a detached `sleep`, writes its own pid to the file
 * at argv[2] once both run, and holds them until it is killed.
 */
const startedFile = process.argv[2] ?? ''

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  yield* fakeNpmRegistry
  yield* spawner.spawn(
    ChildProcess.make('sleep', ['300'], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
  )
  yield* fs.writeFileString(`${startedFile}.partial`, String(process.pid))
  yield* fs.rename(`${startedFile}.partial`, startedFile)

  return yield* Effect.never
}).pipe(Effect.scoped, Effect.provide(BunServices.layer), BunRuntime.runMain)

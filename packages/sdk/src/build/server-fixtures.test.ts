import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { sdk } from './build.test-support'

describe('a server fixture', () => {
  it.live.each(['npm-registry.ts', 'runner-rpc-server.ts'])(
    '%s serves while its stdin is open and exits once it closes',
    fixture =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const tarball = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-server-' }), 'package.tgz')
        const stdin = yield* Queue.unbounded<Uint8Array, Cause.Done>()

        yield* fs.writeFileString(tarball, '')

        const server = yield* spawner.spawn(
          ChildProcess.make('bun', [path.join(yield* sdk, 'fixtures', fixture), tarball], {
            stdin: Stream.fromQueue(stdin),
            stderr: 'inherit'
          })
        )

        yield* server.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)

        expect(yield* server.isRunning).toBe(true)

        yield* Queue.end(stdin)

        expect(yield* server.exitCode.pipe(Effect.timeout('10 seconds'))).toBe(0)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    30_000
  )
})

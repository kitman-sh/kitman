import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { withProcessLock } from './process-lock'

it.live('waits while another process holds the lock, and takes it the moment that one is killed', () =>
  Effect.gen(function* () {
    const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-lock-' })
    const path = `${root}/locks/repo-1`
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    const holder = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [`${import.meta.dirname}/process-lock.fixture.ts`, path], { extendEnv: true })
    )

    yield* holder.stdout.pipe(
      Stream.decodeText,
      Stream.filter(text => text.includes('locked')),
      Stream.runHead
    )

    const locked = yield* Effect.forkChild(withProcessLock(path)(Effect.succeed('mine')))
    yield* Effect.sleep('300 millis')
    expect(locked.pollUnsafe()).toBeUndefined()

    yield* Effect.ignore(holder.kill({ killSignal: 'SIGKILL' }))
    expect(yield* Fiber.join(locked).pipe(Effect.timeout('5 seconds'))).toBe('mine')

    // It frees the lock itself too.
    expect(yield* withProcessLock(path)(Effect.succeed('again'))).toBe('again')
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
)

import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as Stream from 'effect/Stream'
import { takeTurn } from './real-vm-turn.test-global-setup'

/** Another process that has the turn, and what a run that comes now says. */
const besideAnother = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const lock = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-turn-' })}/lock`

  const other = yield* spawner.spawn(
    ChildProcess.make('bun', [`${import.meta.dirname}/real-vm-turn.fixture.ts`, lock], { stderr: 'inherit' })
  )

  yield* other.stdout.pipe(Stream.take(1), Stream.runDrain)

  const said: string[] = []
  const isWaiting = yield* Deferred.make<void>()

  const second = yield* takeTurn({
    lock,
    run: 'the second run',
    say: line =>
      Effect.andThen(
        Effect.sync(() => said.push(line)),
        Deferred.succeed(isWaiting, undefined)
      )
  }).pipe(Effect.forkScoped)

  yield* Deferred.await(isWaiting)

  return { other, second, said, holder: fs.readFileString(lock) }
})

describe('a test run with real VMs', () => {
  it.live('waits while another has the turn, says for what, and goes on once that one ends', () =>
    Effect.gen(function* () {
      const { other, second, said, holder } = yield* besideAnother

      expect(said).toEqual([expect.stringContaining('now it is the first run.')])
      expect(said[0]).toContain('apps/cli/src/environments-<name>.test.ts')
      expect(second.pollUnsafe()).toBeUndefined()

      yield* other.kill()
      yield* Fiber.join(second)
      expect(yield* holder).toBe('the second run')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gets the turn of one that was killed', () =>
    Effect.gen(function* () {
      const { other, second, holder } = yield* besideAnother

      process.kill(other.pid, 'SIGKILL')
      yield* Fiber.join(second)
      expect(yield* holder).toBe('the second run')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts at once when no other has the turn, and leaves it as it ends', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const lock = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-turn-' })}/lock`
      const said: string[] = []
      const turn = takeTurn({ lock, run: 'a run', say: line => Effect.sync(() => void said.push(line)) })

      yield* Effect.scoped(turn)
      yield* Effect.scoped(turn)
      expect(said).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts without a turn where no lock can be made, and says so', () =>
    Effect.gen(function* () {
      const said: string[] = []

      yield* takeTurn({
        lock: '/nonexistent/lock',
        run: 'a run',
        say: line => Effect.sync(() => void said.push(line))
      })

      expect(said).toEqual([expect.stringContaining('without a turn')])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('starts without a turn on a machine without flock, and says so', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-turn-' })

      const run = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [`${import.meta.dirname}/real-vm-turn.fixture.ts`, `${directory}/lock`], {
          extendEnv: true,
          env: { PATH: directory }
        })
      )

      yield* run.stdout.pipe(Stream.take(1), Stream.runDrain)

      const said = yield* run.stderr.pipe(Stream.decodeText(), Stream.take(1), Stream.mkString)

      expect(said).toContain('without a turn')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

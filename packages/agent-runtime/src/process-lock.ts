import { DatabaseSync } from 'node:sqlite'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'

export class ProcessLockFailed extends Data.TaggedError('ProcessLockFailed')<{
  readonly path: string
  readonly reason: string
}> {
  override get message() {
    return `Could not lock ${this.path}: ${this.reason}`
  }
}

const pollInterval = '50 millis'

const sqliteBusy = 5

const tryLock = (path: string) =>
  Effect.try({
    try: () => {
      const lock = new DatabaseSync(path)

      try {
        lock.exec('BEGIN EXCLUSIVE')

        return lock
      } catch (error) {
        lock.close()

        if (Predicate.hasProperty(error, 'errcode') && error.errcode === sqliteBusy) return undefined

        throw error
      }
    },
    catch: error => new ProcessLockFailed({ path, reason: error instanceof Error ? error.message : String(error) })
  })

/**
 * Runs an effect while no other process holds the lock at `path`, waiting for as long as one does. The lock is SQLite's
 * exclusive lock on an empty file, which the operating system frees the moment its holder dies.
 */
export const withProcessLock =
  (path: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* fs.makeDirectory((yield* Path.Path).dirname(path), { recursive: true })

      const acquire = Effect.gen(function* () {
        for (;;) {
          const lock = yield* tryLock(path)

          if (lock !== undefined) return lock
          yield* Effect.interruptible(Effect.sleep(pollInterval))
        }
      })

      return yield* Effect.acquireUseRelease(
        acquire,
        () => effect,
        lock => Effect.sync(() => lock.close())
      )
    })

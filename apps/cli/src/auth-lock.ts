import { DatabaseSync } from 'node:sqlite'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import { userAuthPath } from './config'
import { CliError } from './errors'

// Shorter than the API's refresh-token reuse interval, and longer than a token request's own 30 seconds.
const HoldLimit = '45 seconds'

// Longer than the hold limit, so only a holder that is stopped or stuck makes a waiter give up.
const WaitLimitMs = 60_000

const PollInterval = '50 millis'

const SqliteBusy = 5

/**
 * Runs `use` while no other process changes the auth store. The lock is SQLite's exclusive lock on an empty file: the
 * operating system frees it the moment its holder dies, so nothing has to judge whether a holder is still there.
 */
export function withAuthLock<A, E, R>(authPath: string | undefined, use: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const lockPath = `${authPath ?? (yield* userAuthPath)}.lock`

    yield* fs.makeDirectory(path.dirname(lockPath), { recursive: true, mode: 0o700 })

    return yield* Effect.acquireUseRelease(
      acquire(lockPath),
      () =>
        use.pipe(
          Effect.timeoutOrElse({
            duration: HoldLimit,
            orElse: () => Effect.fail(new CliError({ message: `Gave up changing the login after ${HoldLimit}` }))
          })
        ),
      lock => Effect.sync(() => lock.close())
    )
  })
}

/** Only the wait can be interrupted, so a lock once taken always reaches its release. */
function acquire(lockPath: string) {
  return Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + WaitLimitMs

    while (true) {
      const lock = yield* tryLock(lockPath)

      if (lock) return lock

      if ((yield* Clock.currentTimeMillis) >= deadline)
        return yield* new CliError({
          message: `Another kitman process kept ${lockPath} for ${WaitLimitMs / 1000} seconds`
        })

      yield* Effect.interruptible(Effect.sleep(PollInterval))
    }
  })
}

function tryLock(lockPath: string) {
  return Effect.try({
    try: () => {
      const lock = new DatabaseSync(lockPath)

      try {
        lock.exec('BEGIN EXCLUSIVE')

        return lock
      } catch (error) {
        lock.close()

        if (Predicate.hasProperty(error, 'errcode') && error.errcode === SqliteBusy) return undefined

        throw error
      }
    },
    catch: error =>
      new CliError({ message: `Could not lock ${lockPath}: ${error instanceof Error ? error.message : String(error)}` })
  })
}

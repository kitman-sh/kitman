// oxlint-disable-next-line effecttsgo/node-builtin-import -- the holder's id is written in the same synchronous step that takes the lock
import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import * as Clock from 'effect/Clock'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import { userAuthPath } from './config'
import { CliError } from './errors'

// Shorter than the API's refresh-token reuse interval, and longer than a token request's own 30 seconds.
const HoldLimit = '45 seconds'

// Longer than the hold limit, so only a holder that is stopped or stuck makes a waiter give up.
// It counts from when this waiter first sees the current holder, so a queue of holders that each let go in time never runs it out.
const WaitLimitMs = 60_000

const PollInterval = '50 millis'

const SqliteBusy = 5

/**
 * Runs `use` while no other process changes the auth store. The lock is SQLite's exclusive lock on an empty file: the
 * operating system frees it the moment its holder dies, so nothing has to judge whether a holder is still there. Each
 * holder writes its own id beside the lock, so a waiter can tell a new holder from one that is stuck.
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
    let holder: string | undefined
    let deadline = 0

    while (true) {
      const lock = yield* tryLock(lockPath)

      if (lock) return lock

      const now = yield* Clock.currentTimeMillis
      const current = readHolder(lockPath)

      if (deadline === 0 || current !== holder) {
        holder = current
        deadline = now + WaitLimitMs
      }

      if (now >= deadline)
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
        publishHolder(lockPath)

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

const holderPath = (lockPath: string) => `${lockPath}.holder`

// A fresh file renamed into place never writes through a symlink or into a FIFO that sits at the holder path.
function publishHolder(lockPath: string) {
  const id = SecureRandom.uuidV4Unsafe()
  const staged = `${holderPath(lockPath)}.${id}`

  try {
    writeFileSync(staged, id, { flag: 'wx', mode: 0o600 })
    renameSync(staged, holderPath(lockPath))
  } catch (error) {
    rmSync(staged, { force: true })

    throw error
  }
}

function readHolder(lockPath: string) {
  let holder: number | undefined

  try {
    holder = openSync(holderPath(lockPath), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

    return fstatSync(holder).isFile() ? readFileSync(holder, 'utf8') : undefined
  } catch {
    return undefined
  } finally {
    if (holder !== undefined) closeSync(holder)
  }
}

import { DatabaseSync } from 'node:sqlite'
import { runCommand } from '@kitman/agent-runtime'
import { toIso } from '@kitman/core/time'
import { describe, expect, it } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as TestClock from 'effect/testing/TestClock'
import { readAuthStore, storeAgentCredential, storeSession, writeAuthStore } from './auth'
import { withAuthLock } from './auth-lock'
import { cliTest, failureMessage, join } from './test-support'

const apiUrl = 'https://api.kitman.test'

// Polling starts only after asynchronous filesystem setup has set the acquisition deadline.
const observeSleep = Effect.gen(function* () {
  const clock = yield* Clock.Clock
  const sleeping = yield* Deferred.make<void>()

  return {
    clock: {
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      sleep: duration => Effect.andThen(Deferred.succeed(sleeping, undefined), clock.sleep(duration))
    } satisfies Clock.Clock,
    sleeping: Deferred.await(sleeping)
  }
})

/** Another process's hold on the lock, as far as this connection's SQLite can tell. */
const heldElsewhere = (authPath: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const lock = new DatabaseSync(`${authPath}.lock`)

      lock.exec('BEGIN EXCLUSIVE')

      return lock
    }),
    lock => Effect.sync(() => lock.close())
  )

const isFree = (authPath: string) =>
  Effect.sync(() => {
    const lock = new DatabaseSync(`${authPath}.lock`)

    try {
      lock.exec('BEGIN EXCLUSIVE')

      return true
    } catch {
      return false
    } finally {
      lock.close()
    }
  })

const refreshers = (root: string, count: number, mode: 'refresh' | 'crash-once') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const authPath = join(root, 'auth.json')
    const spent = join(root, 'spent')
    const fixture = new URL('./refresh-session.fixture.ts', import.meta.url).pathname

    yield* fs.makeDirectory(spent)
    yield* writeAuthStore(
      { sessions: { [apiUrl]: { accessToken: 'old-token', refreshToken: 'old-refresh', expiresAt: toIso(0) } } },
      authPath
    )

    // Every process waits for this moment, so they reach the lock together rather than as they happen to start.
    const startAt = String((yield* Clock.currentTimeMillis) + 2_000)

    const exits = yield* Effect.all(
      Array.from({ length: count }, () => Effect.exit(runCommand('bun', [fixture, authPath, spent, startAt, mode]))),
      { concurrency: 'unbounded' }
    )

    return { exits, spent: yield* fs.readDirectory(spent) }
  })

describe('auth lock', () => {
  it.live('lets one holder in at a time and frees the lock afterwards', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        let holders = 0
        let most = 0

        const hold = withAuthLock(
          authPath,
          Effect.gen(function* () {
            holders += 1
            most = Math.max(most, holders)
            yield* Effect.sleep('5 millis')
            holders -= 1
          })
        )

        yield* Effect.all(
          Array.from({ length: 5 }, () => hold),
          { concurrency: 'unbounded' }
        )

        expect(most).toBe(1)
        expect(yield* isFree(authPath)).toBe(true)
      })
    )
  )

  it.live('frees the lock when the work fails', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')

        yield* Effect.exit(withAuthLock(authPath, Effect.fail('refused')))

        expect(yield* isFree(authPath)).toBe(true)
      })
    )
  )

  it.live('frees the lock when the work is interrupted', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const entered = yield* Deferred.make<void>()

        const holding = yield* Effect.forkChild(
          withAuthLock(authPath, Effect.andThen(Deferred.succeed(entered, undefined), Effect.never))
        )

        yield* Deferred.await(entered)

        expect(yield* isFree(authPath)).toBe(false)

        yield* Fiber.interrupt(holding)

        expect(yield* isFree(authPath)).toBe(true)
      })
    )
  )

  it.live('waits for a holder and goes in as soon as it lets go', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const held = yield* Deferred.make<void>()
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()

        const holding = yield* Effect.forkChild(
          withAuthLock(authPath, Effect.andThen(Deferred.succeed(held, undefined), Deferred.await(release)))
        )

        yield* Deferred.await(held)

        const waiting = yield* Effect.forkChild(withAuthLock(authPath, Deferred.succeed(entered, undefined)))

        yield* Effect.sleep('120 millis')

        expect(yield* Deferred.isDone(entered)).toBe(false)

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(holding)
        yield* Fiber.join(waiting)

        expect(yield* Deferred.isDone(entered)).toBe(true)
      })
    )
  )

  it.effect('gives up on a holder that never lets go, and leaves it the lock', () =>
    cliTest(root =>
      Effect.scoped(
        Effect.gen(function* () {
          const authPath = join(root, 'auth.json')

          yield* heldElsewhere(authPath)

          const fs = yield* FileSystem.FileSystem
          const directoryReady = yield* Deferred.make<void>()
          const { clock, sleeping } = yield* observeSleep

          const waiting = yield* Effect.forkChild(
            failureMessage(withAuthLock(authPath, Effect.void)).pipe(
              Effect.provideService(Clock.Clock, clock),
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                makeDirectory: (...args) => Effect.andThen(Deferred.await(directoryReady), fs.makeDirectory(...args))
              })
            )
          )

          // Filesystem setup can still be pending when the test starts advancing time.
          yield* TestClock.adjust('59 seconds')
          yield* Deferred.succeed(directoryReady, undefined)
          yield* sleeping
          yield* TestClock.adjust('59 seconds')

          expect(waiting.pollUnsafe()).toBeUndefined()

          yield* TestClock.adjust('2 seconds')

          expect(yield* Fiber.join(waiting)).toBe(`Another kitman process kept ${authPath}.lock for 60 seconds`)
          expect(yield* isFree(authPath)).toBe(false)
        })
      )
    )
  )

  it.effect('leaves a holder its lock when a waiter is interrupted', () =>
    cliTest(root =>
      Effect.scoped(
        Effect.gen(function* () {
          const authPath = join(root, 'auth.json')

          yield* heldElsewhere(authPath)

          const { clock, sleeping } = yield* observeSleep

          const waiting = yield* Effect.forkChild(
            withAuthLock(authPath, Effect.void).pipe(Effect.provideService(Clock.Clock, clock))
          )

          yield* sleeping
          yield* Fiber.interrupt(waiting)

          expect(yield* isFree(authPath)).toBe(false)
        })
      )
    )
  )

  it.effect('stops work that would hold the lock too long', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const entered = yield* Deferred.make<void>()

        const holding = yield* Effect.forkChild(
          failureMessage(withAuthLock(authPath, Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)))
        )

        yield* Deferred.await(entered)
        yield* TestClock.adjust('45 seconds')

        expect(yield* Fiber.join(holding)).toBe('Gave up changing the login after 45 seconds')
        expect(yield* isFree(authPath)).toBe(true)
      })
    )
  )

  it.live('loses no write when processes change the store at once', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const authPath = join(root, 'auth.json')
        const urls = Array.from({ length: 5 }, (_, index) => `https://api-${index}.kitman.test`)

        yield* Effect.all(
          [
            ...urls.map(url => storeSession(url, { accessToken: url }, authPath)),
            storeAgentCredential(
              apiUrl,
              'tool',
              { agentId: 'agent', privateKeyJwk: { kty: 'OKP' }, publicKeyJwk: { kty: 'OKP' } },
              authPath
            )
          ],
          { concurrency: 'unbounded' }
        )

        const auth = yield* readAuthStore(authPath)

        expect(Object.keys(auth.sessions).sort()).toEqual(urls)
        expect(auth.agentCredentials?.[apiUrl]?.['tool']?.agentId).toBe('agent')
      })
    )
  )

  it.live(
    'lets processes refreshing one session make one token request, and all succeed',
    () =>
      cliTest(root =>
        Effect.gen(function* () {
          const { exits, spent } = yield* refreshers(root, 5, 'refresh')

          expect(exits.map(exit => (Exit.isSuccess(exit) ? exit.value.trim() : 'failed'))).toEqual(
            Array.from({ length: 5 }, () => 'new-token')
          )
          expect(spent).toEqual(['old-refresh'])
        })
      ),
    30_000
  )

  it.live(
    'lets the waiters go on at once when a holder is killed during its token request',
    () =>
      cliTest(root =>
        Effect.gen(function* () {
          const { exits, spent } = yield* refreshers(root, 5, 'crash-once')
          const finished = exits.filter(Exit.isSuccess).map(exit => exit.value.trim())

          expect(finished).toEqual(Array.from({ length: 4 }, () => 'new-token'))
          expect(spent.sort()).toEqual(['crashed', 'old-refresh'])
        })
      ),
    30_000
  )
})

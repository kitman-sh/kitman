import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as Fiber from 'effect/Fiber'
import * as LogLevel from 'effect/LogLevel'
import { MixedScheduler, Scheduler } from 'effect/Scheduler'
import { Worker } from 'node:worker_threads'

/** What a fiber is doing, as the log names it when it blocks the API. The fibers it forks have its name too. */
export const CurrentWork = Context.Reference<string>('@kitman/api/CurrentWork', {
  defaultValue: () => 'background work'
})

/** How often the main thread shows it is free, and how often the watch looks. */
const beatMillis = 50

/** A second, less the beat and the look that can each come late, so every block of a second is logged. */
const blockedMillis = 1_000 - 2 * beatMillis

const maxNameBytes = 512

/** Shared with the watch: how many beats there were, the beat the work was named at, and its name's length. */
const counters = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT))

const beats = 0

const namedAt = 1

const nameLength = 2

const nameBytes = new Uint8Array(new SharedArrayBuffer(maxNameBytes))

const encoder = new TextEncoder()

let named: string | undefined

let namedFor: Context.Context<never> | undefined

const isNamedSinceBeat = () => counters[namedAt] === counters[beats]

/** Names the work the main thread turns to outside a fiber, such as a request it has just taken. */
export const turnTo = (work: string) => {
  namedFor = undefined

  if (work !== named) {
    const bytes = encoder.encode(work).subarray(0, maxNameBytes)

    nameBytes.set(bytes)
    counters[nameLength] = bytes.length
    named = work
  }

  counters[namedAt] = counters[beats] ?? 0
}

/** Names the work of each fiber as it runs. It is asked before every operation, so it looks a name up only once. */
class NamingScheduler extends MixedScheduler {
  override shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
    if (fiber.context !== namedFor || !isNamedSinceBeat()) {
      turnTo(fiber.getRef(CurrentWork))
      namedFor = fiber.context
    }

    return super.shouldYield(fiber)
  }
}

/** Has every fiber of `effect` name its work. */
export const namingWork = Effect.provideService(Scheduler, new NamingScheduler())

/**
 * Runs in a thread of its own, since a blocked main thread can log nothing, and is killed when the block lasts. It
 * writes to the file descriptor itself: a worker's console goes through the main thread.
 */
const watchSource = `
const { writeSync } = require('node:fs')
const { workerData } = require('node:worker_threads')
const { counters, nameBytes, beatMillis, blockedMillis, fd } = workerData

let seen = Atomics.load(counters, ${beats})
let freeAt = performance.now()
let lookedAt = freeAt
let blocked

const log = (message, level, annotations) => {
  try {
    writeSync(fd, JSON.stringify({
      message,
      level,
      timestamp: new Date().toISOString(),
      annotations: { service: 'kitman-api', ...annotations },
      spans: {},
      fiberId: '#main-thread-watch'
    }) + '\\n')

    return true
  } catch {
    return false
  }
}

const work = () => {
  const name = new TextDecoder().decode(nameBytes.slice(0, Atomics.load(counters, ${nameLength})))

  return Atomics.load(counters, ${namedAt}) === seen ? { work: name } : { work: 'unknown', last_work: name }
}

setInterval(() => {
  const now = performance.now()
  const late = now - lookedAt - beatMillis
  lookedAt = now

  // This thread was held up too, so the whole process was: that is not the main thread's work.
  if (late > blockedMillis / 2) freeAt += late

  const beat = Atomics.load(counters, ${beats})

  if (beat !== seen) {
    if (blocked !== undefined)
      log('api.unblocked', 'WARN', { ...blocked, blocked_ms: Math.round(now - freeAt) })
    seen = beat
    freeAt = now
    blocked = undefined
  } else if (blocked === undefined && now - freeAt >= blockedMillis) {
    const found = work()

    if (log('api.blocked', 'WARN', { ...found, blocked_ms: Math.round(now - freeAt) })) blocked = found
  }
}, beatMillis)
`

/**
 * Logs `api.blocked` with the work the main thread is at once that keeps it from anything else for a second, and
 * `api.unblocked` with how long that took once it is over, as JSON lines on `fd`, until the scope closes.
 */
export const watchMainThread = ({ fd = 1 }: { readonly fd?: number } = {}) =>
  Effect.gen(function* () {
    if (!(yield* LogLevel.isEnabled('Warn'))) return
    const context = yield* Effect.context<never>()

    // On a scheduler that names nothing, so the beat never passes for the work.
    yield* Effect.sleep(beatMillis).pipe(
      Effect.andThen(Effect.sync(() => Atomics.add(counters, beats, 1))),
      Effect.forever,
      Effect.provideService(Scheduler, new MixedScheduler()),
      Effect.forkScoped
    )

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const watch = new Worker(watchSource, {
          eval: true,
          workerData: { counters, nameBytes, beatMillis, blockedMillis, fd }
        })

        watch.unref()
        watch.on('error', (error: Error) =>
          Effect.runForkWith(context)(
            Effect.logError('api.main_thread_watch_failed').pipe(Effect.annotateLogs({ error_type: error.name }))
          )
        )

        return watch
      }),
      watch => Effect.promise(() => watch.terminate())
    )
  })

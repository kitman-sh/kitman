import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { Elysia } from 'elysia'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the log is read while the main thread is blocked
import { closeSync, openSync, readFileSync } from 'node:fs'
import { CurrentWork, namingWork, turnTo, watchMainThread } from './main-thread-watch'
import { effectPlugin } from './plugins/effect'

type Line = {
  readonly message: string
  readonly level: string
  readonly annotations: { readonly work: string; readonly last_work?: string; readonly blocked_ms: number }
}

/** The watch's log, which can be read while the main thread is blocked. */
const watched = Effect.gen(function* () {
  const path = yield* Effect.flatMap(FileSystem.FileSystem, files => files.makeTempFileScoped())

  const fd = yield* Effect.acquireRelease(
    Effect.sync(() => openSync(path, 'a')),
    opened => Effect.sync(() => closeSync(opened))
  )

  yield* watchMainThread({ fd })
  // The watch's thread has started once it has seen a few beats.
  yield* Effect.sleep('500 millis')

  return (): readonly Line[] =>
    readFileSync(path, 'utf8')
      .split('\n')
      .filter(line => line !== '')
      .map(line => JSON.parse(line))
}).pipe(Effect.provide(BunServices.layer))

const messages = (lines: readonly Line[]) => lines.map(({ message, annotations }) => [message, annotations.work])

/** Keeps the main thread from anything else until `done`, or for `millis`. */
const block = (millis: number, done: () => boolean = () => false) => {
  const until = performance.now() + millis

  while (performance.now() < until && !done());
}

/** Blocks until the watch has logged something, and gives what it had logged by then. */
const blockUntilLogged = (logged: () => readonly Line[]) => {
  block(20_000, () => logged().length > 0)

  return logged()
}

describe('watchMainThread', () => {
  it.live('names the work that blocks the API while it still does, and says how long it took once it is over', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      const during = yield* Effect.sync(() => blockUntilLogged(logged)).pipe(
        Effect.provideService(CurrentWork, 'change request reconciliation')
      )

      expect(during).toMatchObject([
        { message: 'api.blocked', level: 'WARN', annotations: { work: 'change request reconciliation' } }
      ])
      expect(during[0]?.annotations.blocked_ms).toBeGreaterThanOrEqual(900)

      yield* Effect.sleep('500 millis')

      expect(messages(logged())).toEqual([
        ['api.blocked', 'change request reconciliation'],
        ['api.unblocked', 'change request reconciliation']
      ])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('logs nothing of work that lets the API go on within a second', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      yield* Effect.sync(() => block(400))
      yield* Effect.sleep('200 millis')
      yield* Effect.sync(() => block(400))
      yield* Effect.sleep('200 millis')

      expect(logged()).toEqual([])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('names a request by its route and the ids in it, whatever other fibers did before', () =>
    Effect.gen(function* () {
      const logged = yield* watched
      const runId = '01a28018-e164-76a2-9474-0326407f7941'

      const app = new Elysia()
        .use(effectPlugin(yield* Effect.context<never>()))
        .get('/v1/runs/:runId/files/:name', ({ run }) => run(Effect.sync(() => messages(blockUntilLogged(logged)))))

      const response = yield* Effect.promise(() =>
        app.handle(new Request(`http://localhost/v1/runs/${runId}/files/secret-name`))
      )

      expect(yield* Effect.promise(() => response.json())).toEqual([
        ['api.blocked', `GET /v1/runs/:runId/files/:name runId=${runId}`]
      ])
    }).pipe(Effect.scoped, namingWork)
  )

  it.live('names work done outside a fiber', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      yield* Effect.sync(() => {
        turnTo('POST /v1/auth/*')
        blockUntilLogged(logged)
      })

      expect(messages(logged())[0]).toEqual(['api.blocked', 'POST /v1/auth/*'])
    }).pipe(Effect.scoped)
  )

  it.live('says it cannot tell the work when nothing has named it since the main thread was last free', () =>
    Effect.gen(function* () {
      const logged = yield* watched

      turnTo('GET /v1/health')
      yield* Effect.sleep('300 millis')
      yield* Effect.sync(() => blockUntilLogged(logged))

      expect(logged()[0]?.annotations).toMatchObject({ work: 'unknown', last_work: 'GET /v1/health' })
    }).pipe(Effect.scoped)
  )
})

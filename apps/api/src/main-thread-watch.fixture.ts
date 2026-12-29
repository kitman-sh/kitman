import * as BunServices from '@effect/platform-bun/BunServices'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the log is read while the main thread is blocked
import { closeSync, openSync, readFileSync } from 'node:fs'
import { watchMainThread } from './main-thread-watch'

type Line = {
  readonly message: string
  readonly level: string
  readonly annotations: { readonly work: string; readonly last_work?: string; readonly blocked_ms: number }
}

/** The watch's log, which can be read while the main thread is blocked. */
export const watched = Effect.gen(function* () {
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

export const messages = (lines: readonly Line[]) => lines.map(({ message, annotations }) => [message, annotations.work])

/** Keeps the main thread from anything else until `done`, or for `millis`. */
export const block = (millis: number, done: () => boolean = () => false) => {
  const until = performance.now() + millis

  while (performance.now() < until && !done());
}

/** Blocks until the watch has logged something, and gives what it had logged by then. */
export const blockUntilLogged = (logged: () => readonly Line[]) => {
  block(20_000, () => logged().length > 0)

  return logged()
}

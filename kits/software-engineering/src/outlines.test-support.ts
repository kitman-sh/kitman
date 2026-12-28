import * as BunServices from '@effect/platform-bun/BunServices'
import { readOutlines } from '@kitman-sh/sdk/build'
import * as Effect from 'effect/Effect'
import * as Path from 'effect/Path'

let cached: Promise<Effect.Success<ReturnType<typeof readOutlines>>> | undefined

/** Reads the Kit's Loop outlines once per test process, shared by outline and question-classification tests. */
export const readKitOutlines = () => {
  cached ??= Effect.runPromise(
    Effect.gen(function* () {
      const path = yield* Path.Path

      return yield* readOutlines(path.resolve(import.meta.dir, '..'))
    }).pipe(Effect.provide(BunServices.layer))
  )

  return cached
}

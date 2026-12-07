import type * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import { runPromiseWith } from 'effect/Effect'
import Elysia from 'elysia'

export type RunEffect<R> = <A, E>(program: Effect.Effect<A, E, R>, options?: Effect.RunOptions) => Promise<A>

export function effectPlugin<R>(context: Context.Context<R>) {
  const run: RunEffect<R> = runPromiseWith(context)

  return new Elysia({ name: 'kitman/effect' }).derive({ as: 'global' }, () => ({
    run
  }))
}

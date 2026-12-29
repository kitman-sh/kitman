import type * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import Elysia from 'elysia'
import { CurrentWork } from '../main-thread-watch'

export type RunEffect<R> = <A, E>(program: Effect.Effect<A, E, R>, options?: Effect.RunOptions) => Promise<A>

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu

/**
 * A request as the log names it: its route, and of what it is about only ids, as a path can hold a person's words.
 * Elysia gives a route without parameters no `params`, whatever its types say.
 */
const requestWork = (method: string, route: string, params?: Readonly<Record<string, string | undefined>>) =>
  [
    `${method} ${route}`,
    ...Object.entries(params ?? {}).flatMap(([name, value]) =>
      value !== undefined && uuid.test(value) ? [`${name}=${value}`] : []
    )
  ].join(' ')

/** `run`, with what it runs named by the request it is for. */
export const runForRequest =
  <R>(
    run: RunEffect<R>,
    {
      request,
      route,
      params
    }: {
      readonly request: Request
      readonly route: string
      readonly params?: Readonly<Record<string, string | undefined>>
    }
  ): RunEffect<R> =>
  (program, options) =>
    run(Effect.provideService(program, CurrentWork, requestWork(request.method, route, params)), options)

export function effectPlugin<R>(context: Context.Context<R>) {
  const runInContext = Effect.runPromiseWith(context)

  return new Elysia({ name: 'kitman/effect' }).derive({ as: 'global' }, ({ request, route, params }) => ({
    run: runForRequest(runInContext, { request, route, params })
  }))
}

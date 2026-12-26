import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import type * as Scope from 'effect/Scope'
import { Worker } from 'node:worker_threads'
import { ApplicationError } from './errors'

/** Which of a batch of lines match, in order. */
export type LineMatcher = {
  readonly match: (lines: readonly string[], within: Duration.Input) => Effect.Effect<readonly boolean[], Error>
}

/** A search whose pattern did not finish one batch of lines within its time; the request stops there. */
export const searchTimedOut = () =>
  new ApplicationError('search_timeout', 'The search pattern took too long to match; make it simpler or narrower')

const textMatcher = (query: string, caseSensitive: boolean): LineMatcher => {
  const needle = caseSensitive ? query : query.toLowerCase()
  const matches = (line: string) => (caseSensitive ? line.includes(needle) : line.toLowerCase().includes(needle))

  return { match: lines => Effect.succeed(lines.map(matches)) }
}

/** Runs in a worker thread, so a pattern that backtracks without end blocks it alone and is stopped by terminating it. */
const regexWorkerSource = `
const { parentPort, workerData } = require('node:worker_threads')
const pattern = new RegExp(workerData.source, workerData.flags)
parentPort.on('message', lines => parentPort.postMessage(lines.map(line => pattern.test(line))))
`

const regexMatcher = (source: string, flags: string): Effect.Effect<LineMatcher, Error, Scope.Scope> =>
  Effect.gen(function* () {
    // Compiled here too, so an invalid pattern is the caller's error before any worker starts.
    yield* Effect.try({
      try: () => new RegExp(source, flags),
      catch: error =>
        new ApplicationError(
          'invalid_regex',
          `Invalid search pattern: ${error instanceof Error ? error.message : String(error)}`
        )
    })

    const worker = yield* Effect.acquireRelease(
      Effect.sync(() => new Worker(regexWorkerSource, { eval: true, workerData: { source, flags } })),
      started => Effect.promise(() => started.terminate())
    )

    const matched = (lines: readonly string[]) =>
      Effect.callback<readonly boolean[], Error>(resume => {
        const onMessage = (result: readonly boolean[]) => {
          worker.off('error', onError)
          resume(Effect.succeed(result))
        }

        const onError = (error: Error) => {
          worker.off('message', onMessage)
          resume(Effect.fail(error))
        }

        worker.once('message', onMessage)
        worker.once('error', onError)
        worker.postMessage(lines)

        return Effect.sync(() => {
          worker.off('message', onMessage)
          worker.off('error', onError)
        })
      })

    return {
      match: (lines, within) =>
        matched(lines).pipe(
          Effect.timeoutOption(within),
          Effect.flatMap(result =>
            Option.isSome(result)
              ? Effect.succeed(result.value)
              : Effect.andThen(
                  Effect.promise(() => worker.terminate()),
                  Effect.fail(searchTimedOut())
                )
          )
        )
    } satisfies LineMatcher
  })

/**
 * A search's matcher. Literal text matches in the API process; a regex matches in a worker thread of its own, since a
 * pattern such as `(=+)+x` can backtrack for longer than any request may block the process.
 */
export const lineMatcher = (
  query: string,
  mode: 'text' | 'regex',
  caseSensitive: boolean
): Effect.Effect<LineMatcher, Error, Scope.Scope> =>
  mode === 'regex' ? regexMatcher(query, caseSensitive ? 'u' : 'iu') : Effect.succeed(textMatcher(query, caseSensitive))

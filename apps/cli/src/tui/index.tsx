import { createCliRenderer } from '@opentui/core'
import { render } from '@opentui/solid'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import { CliError } from '../errors'
import { KitmanTuiApp } from './app'

/** Renders the TUI and completes when the user quits. */
export const runTui = Effect.gen(function* () {
  const tuiError = <ErrorType,>(error: ErrorType) => new CliError({ message: `TUI failed: ${String(error)}` })
  const renderer = yield* Effect.tryPromise({ try: () => createCliRenderer(), catch: tuiError })
  const quit = yield* Deferred.make<void>()
  renderer.on('destroy', () => Deferred.doneUnsafe(quit, Effect.void))

  yield* Effect.tryPromise({
    try: () => render(() => <KitmanTuiApp onQuit={() => renderer.destroy()} />, renderer),
    catch: tuiError
  })

  yield* Deferred.await(quit)
})

export { KitmanTuiApp }

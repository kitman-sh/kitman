import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Stdio from 'effect/Stdio'
import * as Stream from 'effect/Stream'

/** Serves `server` until stdin closes, as the pipe to the test process that spawned it does however that process ends. */
export const launchUntilStdinCloses = <E, R>(server: Layer.Layer<never, E, R>) =>
  Effect.raceFirst(
    Layer.launch(server),
    Effect.flatMap(Stdio.Stdio, ({ stdin }) => Effect.ignore(Stream.runDrain(stdin)))
  )

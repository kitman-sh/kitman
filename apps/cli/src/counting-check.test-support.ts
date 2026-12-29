import { Engine } from '@kitman/agent-runtime/environment/engine'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'

/** Says how often it ran in its Environment, after 40 lines over 20 seconds. */
export const counts = `echo ran >>/var/tmp/runs
for line in $(seq 40); do echo "line $line"; sleep 0.5; done
echo "runs $(wc -l </var/tmp/runs)"`

/** What it says when it ran once, to its end. */
export const wholeOutput = [...Array.from({ length: 40 }, (_, line) => `line ${line + 1}`), 'runs 1', ''].join('\n')

/** Waits until `counts` has run for 2 seconds in the only Environment of a Runner. */
export const countingIn = (runnerId: string) =>
  Effect.gen(function* () {
    const engine = yield* Engine
    const [environment] = yield* engine.list({ runnerId, kind: 'check' })
    const { id } = yield* Effect.fromNullishOr(environment)
    yield* engine.readFile(id, '/var/tmp/runs', 1024)

    return id
  }).pipe(
    Effect.retry(Schedule.spaced('200 millis')),
    Effect.timeout('2 minutes'),
    Effect.tap(() => Effect.sleep('2 seconds'))
  )

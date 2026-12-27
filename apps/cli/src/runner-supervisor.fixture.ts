import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { computePermits } from '@kitman/agent-runtime/runner-replica'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { supervisedSiblings } from './runner-siblings'
import { runRunnerSupervisor } from './runner-supervisor'
import { takeWorkerEnvironment } from './runner-supervisor-ipc'

const [ends = 'serves'] = process.argv.slice(2)

/** A supervisor of itself: as a worker it says it is ready, then ends as its argument says. */
const program = Effect.gen(function* () {
  const worker = yield* takeWorkerEnvironment

  if (worker === undefined)
    return yield* runRunnerSupervisor([ends], { command: process.execPath, args: [import.meta.path] })

  const siblings = yield* supervisedSiblings(worker)

  yield* siblings.activate({ permits: computePermits(Effect.succeed(1)), reap: () => Effect.void })
  yield* Console.error('worker error')
  yield* Console.log('worker ready')

  if (ends === 'exits-0') return

  if (ends === 'stops') yield* siblings.stopped('its credential was refused')

  if (ends !== 'serves') return yield* Effect.die(ends)

  return yield* Effect.never.pipe(
    Effect.onInterrupt(() => Effect.andThen(Effect.sleep('300 millis'), Console.log('worker finished')))
  )
}).pipe(Effect.scoped, Effect.provide(BunServices.layer))

BunRuntime.runMain(program, { disableErrorReporting: true })

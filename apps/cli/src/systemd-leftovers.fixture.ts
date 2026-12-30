import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { egressService } from './engine-service.test-support'
import { ownHerdrCore } from './own-herdr-core.test-support'

const stdinClosed = Effect.callback<void>(resume => {
  process.stdin.once('close', () => resume(Effect.void))
  process.stdin.resume()
})

/** The process of a test with an Egress and a herdr-core of its own: it prints the Egress's unit once both run. */
const program = Effect.gen(function* () {
  const egress = yield* egressService(yield* Config.String('FIXTURE_RUNNER_ID'))

  yield* ownHerdrCore
  yield* Console.log(egress.unit)
  yield* stdinClosed
}).pipe(Effect.scoped, Effect.provide(BunServices.layer))

BunRuntime.runMain(program)

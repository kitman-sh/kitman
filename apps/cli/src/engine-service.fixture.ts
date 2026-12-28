import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { egressService, engineService } from './engine-service.test-support'
import { mediatedMachines } from './mediated-machines.test-support'

const alpine =
  'mirror.gcr.io/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'

/** Also ends the fixture when the test that started it is killed. */
const stdinClosed = Effect.callback<void>(resume => {
  process.stdin.once('close', () => resume(Effect.void))
  process.stdin.resume()
})

/** The process of a real-VM test: it prints what it started once its VM runs, and holds it until it is ended. */
const program = Effect.gen(function* () {
  const engine = yield* engineService()
  const egress = yield* egressService(engine.runnerId)
  const machines = mediatedMachines(engine.files.socket)
  const machine = yield* machines.create(alpine)

  yield* machines.start(machine, { address: '127.0.0.1:9', token: 'a'.repeat(64), mediated: true })

  const vm = yield* Effect.flatMap(machines.inspect(machine), ({ pid }) => Effect.fromNullishOr(pid))

  yield* Console.log(
    encodeUnknownJsonStringSync({
      runnerId: engine.runnerId,
      vm,
      directories: [engine.files.directory, egress.files.directory]
    })
  )
  yield* stdinClosed
}).pipe(Effect.scoped, Effect.provide(BunServices.layer))

BunRuntime.runMain(program)

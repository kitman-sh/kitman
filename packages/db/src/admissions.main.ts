import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { admissionsCommand } from './admissions'
import { kitmanPgClientLayer } from './pg'

/** `bun run ops:admissions hold "<reason>" | release | status`, against the control plane's POSTGRES_URL. */
Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')
  const operator = yield* Config.String('USER').pipe(Config.withDefault('operator'))

  const lines = yield* admissionsCommand(process.argv.slice(2), operator).pipe(
    Effect.provide(kitmanPgClientLayer({ url, applicationName: 'kitman-ops-admissions' }))
  )

  yield* Effect.forEach(lines, line => Console.log(line), { discard: true })
}).pipe(Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))), BunRuntime.runMain)

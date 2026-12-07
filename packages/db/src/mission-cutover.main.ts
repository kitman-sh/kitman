import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { missionCutoverCheck } from './mission-cutover'
import { kitmanPgClientLayer } from './pg'

/** `bun run db:mission-cutover-check [--scope version]`, read-only, against the control plane's POSTGRES_URL. */
Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')

  const { ok, lines } = yield* missionCutoverCheck(process.argv.slice(2)).pipe(
    Effect.provide(kitmanPgClientLayer({ url, applicationName: 'kitman-mission-cutover-check' }))
  )

  yield* Effect.forEach(lines, line => Console.log(line), { discard: true })

  if (!ok) process.exitCode = 1
}).pipe(Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))), BunRuntime.runMain)

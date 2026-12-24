import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import {
  freezeRepositorySettings,
  gitRepositoryProbe,
  repositoryConfigCutoverCheck,
  thawRepositorySettings
} from '@kitman/db/repository-config-cutover'
import { evaluateDeclaredProfile } from './repository-config-evaluator'

/**
 * `bun run db:repository-config-cutover-check [--freeze | --thaw]` against the control plane's POSTGRES_URL. Read-only
 * without a flag; `--freeze` first refuses writes to a repository's records until the cutover's migration drops them,
 * and `--thaw` takes them again for a cutover that does not ship.
 */
Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')
  const flag = process.argv[2]
  const database = kitmanPgClientLayer({ url, applicationName: 'kitman-repository-config-cutover-check' })

  if (flag !== undefined && flag !== '--freeze' && flag !== '--thaw') {
    yield* Console.error('Usage: bun run db:repository-config-cutover-check [--freeze | --thaw]')
    process.exitCode = 2

    return
  }

  if (flag === '--thaw') {
    yield* thawRepositorySettings.pipe(Effect.provide(database))
    yield* Console.log('Repository settings writes: open')

    return
  }

  if (flag === '--freeze') yield* freezeRepositorySettings.pipe(Effect.provide(database))

  const probe = yield* gitRepositoryProbe(evaluateDeclaredProfile)
  const { ok, lines } = yield* repositoryConfigCutoverCheck(probe).pipe(Effect.provide(database))

  yield* Effect.forEach(lines, line => Console.log(line), { discard: true })

  if (!ok) process.exitCode = 1
}).pipe(
  Effect.provide(Layer.mergeAll(kitmanConfig().pipe(Layer.provide(BunServices.layer)), BunServices.layer)),
  BunRuntime.runMain
)

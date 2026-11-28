import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDbLive } from './db'
import { SecretKeyringLive } from './secret-keyring'
import { SecretStoreLive } from './secret.store'
import { redactStoredFailureSummaries } from './stored-failure-summaries'

/** A release step: rewrites failure summaries stored before writes redacted them. */
const database = Layer.unwrap(
  Effect.map(Config.Redacted('POSTGRES_URL'), url => KitmanDbLive.pipe(Layer.provide(kitmanPgClientLayer({ url }))))
)

redactStoredFailureSummaries().pipe(
  Effect.flatMap(rewritten => Effect.logInfo('failure_summaries_redacted', { rewritten })),
  Effect.provide(
    Layer.provideMerge(SecretStoreLive, Layer.merge(database, SecretKeyringLive)).pipe(
      Layer.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer)))
    )
  ),
  BunRuntime.runMain
)

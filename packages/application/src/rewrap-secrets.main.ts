import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDbLive } from './db'
import { SecretKeyringLive } from './secret-keyring'
import { SecretStore, SecretStoreLive } from './secret.store'

/** The release's step after migrations: re-wraps every Secret's data key under the keyring's first key. */
const database = Layer.unwrap(
  Effect.map(Config.Redacted('POSTGRES_URL'), url => KitmanDbLive.pipe(Layer.provide(kitmanPgClientLayer({ url }))))
)

SecretStore.use(store => store.rewrapAll).pipe(
  Effect.flatMap(rewrapped => Effect.logInfo('secrets_rewrapped', { rewrapped })),
  Effect.provide(
    SecretStoreLive.pipe(
      Layer.provide(Layer.merge(database, SecretKeyringLive)),
      Layer.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer)))
    )
  ),
  BunRuntime.runMain
)

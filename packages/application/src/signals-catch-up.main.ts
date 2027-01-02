import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { catchUpSignals } from './signals-catch-up'

/** A release step: emits missing platform Signals for events at or after each Workspace's signals_started_at. */
const database = Layer.unwrap(
  Effect.map(Config.Redacted('POSTGRES_URL'), url => KitmanDbLive.pipe(Layer.provide(kitmanPgClientLayer({ url }))))
)

Effect.flatMap(KitmanDb, db => catchUpSignals(db)).pipe(
  Effect.flatMap(summary => Effect.logInfo('signals_catch_up_completed', summary)),
  Effect.provide(database.pipe(Layer.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))))),
  BunRuntime.runMain
)

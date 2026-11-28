import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { KitmanDbLive, KitStore, KitStoreLive } from '@kitman/application'
import { kitmanConfig } from '@kitman/core/config-provider'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import { readBuilt, kitFiles } from './kit-builds'

/** The release's migrate step: holds each built official Kit as its npm version. */
const database = Layer.unwrap(
  Effect.map(Config.Redacted('POSTGRES_URL'), url => KitmanDbLive.pipe(Layer.provide(kitmanPgClientLayer({ url }))))
)

Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = yield* kitFiles

  const kits = yield* Effect.forEach(yield* fs.readDirectory(files.built), slug =>
    readBuilt(path.join(files.built, slug))
  )

  yield* (yield* KitStore).storeShippedKits(kits)
  yield* Effect.logInfo('official_kits_stored', { kits: kits.map(kit => `${kit.name}@${kit.version}`) })
}).pipe(
  Effect.provide(
    Layer.merge(
      KitStoreLive.pipe(Layer.provide(database), Layer.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer)))),
      BunServices.layer
    )
  ),
  BunRuntime.runMain
)

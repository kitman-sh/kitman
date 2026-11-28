import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { Pool } from 'pg'

/**
 * Applies the pending migrations in ../drizzle: the call `drizzle-kit migrate` makes, without drizzle-kit, so the
 * release's migrate image can ship this file bundled instead of the toolchain.
 */
Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')

  const pool = yield* Effect.acquireRelease(
    Effect.sync(() => new Pool({ connectionString: Redacted.value(url), max: 1 })),
    pool => Effect.promise(() => pool.end())
  )

  // A data migration reports what it carried and what it could not as notices.
  const notices: string[] = []

  pool.on('connect', client => client.on('notice', notice => notices.push(notice.message ?? '')))

  yield* Effect.tryPromise(() =>
    migrate(drizzle({ client: pool }), { migrationsFolder: new URL('../drizzle', import.meta.url).pathname })
  )
  yield* Effect.forEach(notices, notice => Effect.logInfo(notice), { discard: true })
  yield* Effect.logInfo('migrations_applied')
}).pipe(Effect.scoped, Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))), BunRuntime.runMain)

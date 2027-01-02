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

const migrateAdvisoryLockKey = 'kitman.db.migrate'

/**
 * Applies the pending migrations in ../drizzle: the call `drizzle-kit migrate` makes, without drizzle-kit, so the
 * release's migrate image can ship this file bundled instead of the toolchain.
 */
Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')
  const services = yield* Effect.context<never>()

  const pool = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const created = new Pool({
        connectionString: Redacted.value(url),
        max: 1,
        connectionTimeoutMillis: 10_000,
        options: '-c lock_timeout=5000 -c idle_in_transaction_session_timeout=60000'
      })

      created.on('error', error => {
        Effect.runSyncWith(services)(
          Effect.logError('migrate.pg_pool_error').pipe(
            Effect.annotateLogs({ error_type: error.name, error_message: error.message })
          )
        )
      })

      return created
    }),
    pool => Effect.promise(() => pool.end())
  )

  // A data migration reports what it carried and what it could not as notices.
  const notices: string[] = []

  const client = yield* Effect.acquireRelease(
    Effect.tryPromise(() => pool.connect()),
    client => Effect.sync(() => client.release())
  )

  client.on('notice', notice => notices.push(notice.message ?? ''))

  yield* Effect.acquireUseRelease(
    Effect.tryPromise(() => client.query('select pg_advisory_lock(hashtextextended($1, 0))', [migrateAdvisoryLockKey])),
    () =>
      Effect.tryPromise(() =>
        migrate(drizzle({ client }), { migrationsFolder: new URL('../drizzle', import.meta.url).pathname })
      ),
    () =>
      Effect.tryPromise(() =>
        client.query('select pg_advisory_unlock(hashtextextended($1, 0))', [migrateAdvisoryLockKey])
      ).pipe(
        Effect.catch(error =>
          Effect.logWarning('migrate.advisory_unlock_failed').pipe(Effect.annotateLogs({ error: String(error) }))
        )
      )
  )
  yield* Effect.forEach(notices, notice => Effect.logInfo(notice), { discard: true })
  yield* Effect.logInfo('migrations_applied')
}).pipe(Effect.scoped, Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))), BunRuntime.runMain)

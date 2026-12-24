import { KitmanDb } from '@kitman/application'
import * as RuntimeType from '@kitman/core/runtime-type'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { AppConfig } from './config'

export const PgClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* AppConfig
    const maxConnections = yield* Config.Int('KITMAN_PG_MAX_CONNECTIONS').pipe(Config.withDefault(10))

    return kitmanPgClientLayer({ url: config.postgresUrl, applicationName: 'kitman-api', maxConnections })
  })
)

const dbEffect = PgDrizzle.makeWithDefaults()

export type DbValue = Effect.Success<typeof dbEffect>

export class Db extends Context.Service<Db, Effect.Success<typeof dbEffect>>()('Db') {}

export const DbLive = Layer.effect(Db)(dbEffect)

export const KitmanDbFromApiDbLive = Layer.effect(
  KitmanDb,
  Effect.map(Db, db => KitmanDb.of(db))
)

/** Whether a query failed on a unique constraint, however deep the driver wrapped the Postgres error. */
export function isUniqueConstraintError<ErrorType>(error: ErrorType): boolean {
  if (!RuntimeType.isObject(error) || error === null) return false
  const code = Object.getOwnPropertyDescriptor(error, 'code')?.value
  const cause = Object.getOwnPropertyDescriptor(error, 'cause')?.value

  if (code === '23505') return true

  if (Cause.isCause(error))
    return error.reasons.some(
      reason =>
        (Cause.isFailReason(reason) && isUniqueConstraintError(reason.error)) ||
        (Cause.isDieReason(reason) && isUniqueConstraintError(reason.defect))
    )

  return (
    isUniqueConstraintError(cause) || isUniqueConstraintError(Object.getOwnPropertyDescriptor(error, 'reason')?.value)
  )
}

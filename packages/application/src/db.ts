import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

const dbEffect = PgDrizzle.makeWithDefaults()

export type KitmanDbValue = Effect.Success<typeof dbEffect>

export class KitmanDb extends Context.Service<KitmanDb, Effect.Success<typeof dbEffect>>()('KitmanDb') {}

export const KitmanDbLive = Layer.effect(KitmanDb)(dbEffect)

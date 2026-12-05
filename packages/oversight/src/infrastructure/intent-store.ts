import { runIntents } from '@kitman/db'
import type { JsonValue } from '@kitman/core/runtime-type'
import { asc, desc, eq, sql } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { IntentChanged } from '../application/errors'
import { IntentStore, type IntentRecord } from '../application/ports'
import { Intent } from '../domain/intent'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

/** A database handle or a transaction on one. */
export type Queryable = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

const decodeIntent = Schema.decodeUnknownEffect(Intent)

const encodeIntent = Schema.encodeEffect(Intent)

const recordOf = (row: typeof runIntents.$inferSelect) =>
  Effect.map(Effect.orDie(decodeIntent(row.intentJson)), (intent): IntentRecord => ({
    runId: row.runId,
    intent,
    change: row.change,
    author: { actorType: row.authorActorType, actorId: row.authorActorId },
    at: row.createdAt
  }))

const latestOn = (db: Queryable, runId: string) =>
  Effect.map(
    Effect.flatMap(
      db.select().from(runIntents).where(eq(runIntents.runId, runId)).orderBy(desc(runIntents.version)).limit(1),
      rows => Effect.forEach(rows, recordOf)
    ),
    ([record]) => record
  )

const appendOn = (db: Queryable, record: IntentRecord) =>
  Effect.flatMap(
    Effect.flatMap(Effect.orDie(encodeIntent(record.intent)), (intentJson: JsonValue) =>
      db
        .insert(runIntents)
        .values({
          runId: record.runId,
          version: record.intent.version,
          intentJson,
          change: record.change,
          authorActorType: record.author.actorType,
          authorActorId: record.author.actorId,
          createdAt: record.at
        })
        .onConflictDoNothing()
        .returning({ version: runIntents.version })
    ),
    inserted =>
      inserted.length === 1
        ? Effect.void
        : Effect.fail(new IntentChanged({ message: 'Someone amended the Intent first; read it again' }))
  )

const lockOn = (db: Queryable, runId: string) =>
  Effect.asVoid(db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`intent:${runId}`}, 0))`))

/** Intent versions in Postgres, through `db`, which may be the transaction that records the cause. */
export const intentStoreOn = (db: Queryable) =>
  Layer.succeed(IntentStore)({
    latest: runId => latestOn(db, runId),
    history: runId =>
      Effect.flatMap(
        db.select().from(runIntents).where(eq(runIntents.runId, runId)).orderBy(asc(runIntents.version)),
        rows => Effect.forEach(rows, recordOf)
      ),
    append: record => appendOn(db, record),
    lock: runId => lockOn(db, runId),
    appendNext: (runId, next) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          yield* lockOn(tx, runId)
          const record = yield* next(yield* latestOn(tx, runId))

          if (record !== undefined) yield* appendOn(tx, record)

          return record
        })
      )
  })

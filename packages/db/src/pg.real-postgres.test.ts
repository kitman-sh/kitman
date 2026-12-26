import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { sql } from 'drizzle-orm'
import * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Random from 'effect/Random'
import * as Redacted from 'effect/Redacted'
import { afterCommit, beforeCommit, gatherBeforeCommit, kitmanPgClientLayer, type Gathering } from './pg'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

contract('kitmanPgClientLayer', () => {
  layer(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? '') }))(it => {
    it.effect('opens sessions without JIT, alongside the options the URL sets', () =>
      Effect.gen(function* () {
        const rows = yield* (yield* PgClient.PgClient).unsafe(
          `SELECT current_setting('jit') AS jit, current_setting('synchronous_commit') AS commit`
        )

        expect(rows).toEqual([{ jit: 'off', commit: 'off' }])
      })
    )

    it.effect("runs what a transaction queues before commit after its work, without a rolled-back savepoint's", () =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults()
        const name = `before_commit_${yield* Random.nextIntBetween(0, 1_000_000)}`
        const table = sql.identifier(name)
        const write = (label: string) => Effect.orDie(db.execute(sql`INSERT INTO ${table} (label) VALUES (${label})`))

        yield* db.execute(sql`CREATE TABLE ${table} (position serial PRIMARY KEY, label text NOT NULL)`)
        yield* beforeCommit(write('outside'))

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.transaction(() => beforeCommit(write('queued')))

            const rolledBack = yield* Effect.exit(
              tx.transaction(() => Effect.andThen(beforeCommit(write('rolled back')), Effect.fail('abort')))
            )

            expect(Exit.isFailure(rolledBack)).toBe(true)
            yield* write('work')
          })
        )

        const rows = yield* (yield* PgClient.PgClient).unsafe(`SELECT label FROM ${name} ORDER BY position`)

        yield* db.execute(sql`DROP TABLE ${table}`)
        expect(rows).toEqual([{ label: 'outside' }, { label: 'work' }, { label: 'queued' }])
      })
    )

    it.effect("runs what a transaction queues for after commit once it commits, without a rolled-back one's", () =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults()
        const key = yield* Random.nextIntBetween(1, 1_000_000)
        const name = `after_commit_${key}`
        const table = sql.identifier(name)
        const write = (label: string) => Effect.orDie(db.execute(sql`INSERT INTO ${table} (label) VALUES (${label})`))

        // Whether the transaction's advisory lock is still held where `label` is written.
        const locked = (label: string) =>
          Effect.orDie(
            db.execute(
              sql`INSERT INTO ${table} (label) SELECT ${label} || ' sees the lock: ' || EXISTS (
                SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = ${key} AND granted
              )`
            )
          )

        yield* db.execute(sql`CREATE TABLE ${table} (position serial PRIMARY KEY, label text NOT NULL)`)
        yield* afterCommit(write('outside'))

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.execute(sql`SELECT pg_advisory_xact_lock(${key}::bigint)`)
            yield* tx.transaction(() => afterCommit(locked('after')))
            yield* Effect.ignore(
              tx.transaction(() => Effect.andThen(afterCommit(write('rolled back')), Effect.fail('undo')))
            )
            yield* beforeCommit(write('before'))
            yield* locked('work')
          })
        )

        yield* Effect.ignore(db.transaction(() => Effect.andThen(afterCommit(write('aborted')), Effect.fail('abort'))))

        const rows = yield* (yield* PgClient.PgClient).unsafe(`SELECT label FROM ${name} ORDER BY position`)

        yield* db.execute(sql`DROP TABLE ${table}`)
        expect(rows).toEqual([
          { label: 'outside' },
          { label: 'work sees the lock: true' },
          { label: 'before' },
          { label: 'after sees the lock: false' }
        ])
      })
    )

    it.effect('hands what a transaction and its savepoints gather to one run, before everything else it queued', () =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults()
        const name = `gather_before_commit_${yield* Random.nextIntBetween(0, 1_000_000)}`
        const table = sql.identifier(name)
        const write = (label: string) => Effect.orDie(db.execute(sql`INSERT INTO ${table} (label) VALUES (${label})`))
        const labels: Gathering<string> = { run: items => write(items.join(', ')) }

        yield* db.execute(sql`CREATE TABLE ${table} (position serial PRIMARY KEY, label text NOT NULL)`)

        yield* db.transaction(tx =>
          Effect.gen(function* () {
            yield* beforeCommit(write('later'))
            yield* gatherBeforeCommit(labels, 'first')
            yield* tx.transaction(() =>
              Effect.andThen(beforeCommit(write('savepoint later')), gatherBeforeCommit(labels, 'savepoint'))
            )
            yield* Effect.ignore(
              tx.transaction(() => Effect.andThen(gatherBeforeCommit(labels, 'rolled back'), Effect.fail('undo')))
            )
            yield* gatherBeforeCommit(labels, 'last')
          })
        )

        const rows = yield* (yield* PgClient.PgClient).unsafe(`SELECT label FROM ${name} ORDER BY position`)

        yield* db.execute(sql`DROP TABLE ${table}`)
        expect(rows).toEqual([{ label: 'first, savepoint, last' }, { label: 'later' }, { label: 'savepoint later' }])
      })
    )

    it.effect('runs what a gathered run queues itself after everything else the transaction queued', () =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults()
        const name = `gather_queues_${yield* Random.nextIntBetween(0, 1_000_000)}`
        const table = sql.identifier(name)
        const write = (label: string) => Effect.orDie(db.execute(sql`INSERT INTO ${table} (label) VALUES (${label})`))

        const labels: Gathering<string> = {
          run: items => Effect.andThen(write(items.join(', ')), beforeCommit(write('announced')))
        }

        yield* db.execute(sql`CREATE TABLE ${table} (position serial PRIMARY KEY, label text NOT NULL)`)

        yield* db.transaction(() => Effect.andThen(beforeCommit(write('later')), gatherBeforeCommit(labels, 'settled')))

        const rows = yield* (yield* PgClient.PgClient).unsafe(`SELECT label FROM ${name} ORDER BY position`)

        yield* db.execute(sql`DROP TABLE ${table}`)
        expect(rows).toEqual([{ label: 'settled' }, { label: 'later' }, { label: 'announced' }])
      })
    )

    it.effect('reruns the transaction Postgres aborts to break a deadlock, so both commit', () =>
      Effect.gen(function* () {
        const db = yield* PgDrizzle.makeWithDefaults()
        const name = `deadlock_${yield* Random.nextIntBetween(0, 1_000_000)}`
        const table = sql.identifier(name)

        yield* db.execute(sql`CREATE TABLE ${table} (id int PRIMARY KEY, writes int NOT NULL)`)
        yield* db.execute(sql`INSERT INTO ${table} VALUES (1, 0), (2, 0)`)

        const holding = [yield* Deferred.make<void>(), yield* Deferred.make<void>()] as const

        // Each takes one row, waits until the other holds the other row, then asks for it.
        const write = (first: number, second: number, mine: Deferred.Deferred<void>, theirs: Deferred.Deferred<void>) =>
          db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql`UPDATE ${table} SET writes = writes + 1 WHERE id = ${first}`)
              yield* Deferred.succeed(mine, undefined)
              yield* Deferred.await(theirs)
              yield* tx.execute(sql`UPDATE ${table} SET writes = writes + 1 WHERE id = ${second}`)
            })
          )

        yield* Effect.all([write(1, 2, holding[0], holding[1]), write(2, 1, holding[1], holding[0])], {
          concurrency: 2
        })

        const rows = yield* (yield* PgClient.PgClient).unsafe(`SELECT id, writes FROM ${name} ORDER BY id`)

        yield* db.execute(sql`DROP TABLE ${table}`)
        expect(rows).toEqual([
          { id: 1, writes: 2 },
          { id: 2, writes: 2 }
        ])
      })
    )
  })
})

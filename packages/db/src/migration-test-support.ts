import * as BunServices from '@effect/platform-bun/BunServices'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as Random from 'effect/Random'
import * as Redacted from 'effect/Redacted'
import * as Schedule from 'effect/Schedule'
import { digestSha256 } from '@kitman/core/crypto'
import pg from 'pg'
import { kitmanPgClientLayer, type KitmanPgClientOptions } from './pg'
import { testPostgresUrl } from './test-postgres'

/**
 * Every migration, read from disk rather than through `import.meta.glob`: vitest's module cache keys a module by its own
 * source, so a glob would keep the migrations it saw before the newest one was generated.
 */
const migrationsOnDisk = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const drizzle = path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', 'drizzle')
  const names = (yield* fs.readDirectory(drizzle)).filter(name => /^\d{14}_/.test(name)).toSorted()

  return yield* Effect.forEach(names, name =>
    Effect.map(fs.readFileString(path.join(drizzle, name, 'migration.sql')), sql => ({ name, sql }))
  )
}).pipe(Effect.provide(BunServices.layer), Effect.orDie)

/** The migration whose name ends in `_${suffix}`, which a rebase keeps while it renews the timestamp before it. */
export const migrationNamed = (suffix: string) =>
  Effect.flatMap(migrationsOnDisk, migrations => {
    const [named, ...more] = migrations.filter(migration => migration.name.slice(15) === suffix)

    return named === undefined || more.length > 0
      ? Effect.die(`not one migration is named ${suffix}`)
      : Effect.succeed(named.name)
  })

export class ScriptFailed extends Data.TaggedError('ScriptFailed')<{ readonly cause: unknown }> {}

/** Applies migrations to the scratch database as `drizzle-kit migrate` does: each chunk as one simple query. */
export class Migrations extends Context.Service<
  Migrations,
  {
    /** Applies the named migration, returning the notices it raised. */
    readonly apply: (name: string) => Effect.Effect<readonly string[]>
    /** Applies the named migration and every later one before `before`, if given, as a deploy does. */
    readonly applyFrom: (name: string, before?: string) => Effect.Effect<void>
    /** Runs a script as `psql -v ON_ERROR_STOP=1` does: up to its first error, whose open transaction then rolls back. */
    readonly script: (sql: string) => Effect.Effect<void, ScriptFailed>
  }
>()('@kitman/db/Migrations') {}

const connect = (url: string) =>
  Effect.acquireRelease(
    Effect.promise(() => {
      const client = new pg.Client({ connectionString: url })

      return client.connect().then(() => client)
    }),
    client => Effect.promise(() => client.end())
  )

const query = (client: pg.Client, sql: string) => Effect.promise(() => client.query(sql))

const trashPrefix = 'kitman_trash_'

/**
 * Drops the scratch databases released layers left as trash; none of them is in use any more. One at a time on one
 * connection: it runs beside the tests (see the global setup), which need every connection the server allows.
 */
export const dropTrash = Effect.gen(function* () {
  if (testPostgresUrl === undefined) return
  const admin = yield* connect(testPostgresUrl)

  // One dropper at a time: each test codebase's setup starts one, and two would wait on each other's drops.
  if (!(yield* query(admin, `SELECT pg_try_advisory_lock(hashtext('${trashPrefix}')) AS locked`)).rows[0]?.locked)
    return

  const trash = (yield* query(admin, `SELECT datname FROM pg_database WHERE datname LIKE '${trashPrefix}%'`)).rows.map(
    (row: { readonly datname: string }) => row.datname
  )

  // Trash left behind goes with the next run's.
  for (const database of trash)
    yield* Effect.ignore(Effect.tryPromise(() => admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)))
}).pipe(Effect.scoped)

/**
 * Lets one worker at a time build a template, each on the longest saved prefix, so parallel suites do not replay the
 * same migrations side by side. Only the build holds it: copying a saved template needs no lock, and holding it for
 * those copies kept tests waiting past their timeouts when several full suites ran at once.
 */
const withTemplateLock = <A, E, R>(admin: pg.Client, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    query(admin, `SELECT pg_advisory_lock(hashtext('kitman_template'))`),
    () => effect,
    () => Effect.ignore(query(admin, `SELECT pg_advisory_unlock(hashtext('kitman_template'))`))
  )

const terminateSessionsSql = (database: string) =>
  `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database}' AND usename = current_user`

const renameToTrash = (admin: pg.Client, database: string) =>
  Effect.tryPromise(() =>
    admin
      .query(terminateSessionsSql(database))
      .then(() => admin.query(`ALTER DATABASE "${database}" RENAME TO "${trashPrefix}${database}"`))
  ).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 10 }), Effect.ignore)

/**
 * Drops a scratch database at once where the server does not fsync, as a check's Postgres in memory, which would fill up
 * before a next run dropped the trash. Elsewhere a drop waits on a checkpoint of every dirty buffer on the server, seconds
 * while other suites write, so `dropTrash` drops the trash together before the next run.
 */
const discard = (admin: pg.Client, database: string) =>
  Effect.gen(function* () {
    const { fsync } = (yield* query(admin, 'SHOW fsync')).rows[0]

    if (fsync === 'on') return yield* renameToTrash(admin, database)

    yield* Effect.tryPromise(() => admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)).pipe(
      Effect.catch(() => renameToTrash(admin, database))
    )
  }).pipe(Effect.ignoreCause)

const safeTag = (tag: string) =>
  tag
    .toLowerCase()
    .replaceAll(/[^a-z0-9_]/g, '_')
    .slice(0, 16)

type MigrationOnDisk = Effect.Success<typeof migrationsOnDisk>[number]

const applyMigration = (client: pg.Client, migration: MigrationOnDisk) =>
  Effect.gen(function* () {
    for (const chunk of migration.sql.split('--> statement-breakpoint'))
      if (chunk.trim().length > 0) yield* query(client, chunk)
  })

const uniqueDatabase = (prefix: string) =>
  Effect.map(Random.nextIntBetween(0, 1_000_000), number => `${prefix}_${process.pid}_${number}`)

/** The saved copy of the database migrated through all of `migrations`, built when there is none; none for no migration. */
const savedTemplate = (admin: pg.Client, serverUrl: string, migrations: readonly MigrationOnDisk[]) =>
  Effect.gen(function* () {
    // Names a saved copy of the database migrated through each migration by a digest of every migration up to it, so
    // a copy is found again only while that prefix of migrations is unchanged.
    const prefixTemplates: Array<string> = []

    for (const migration of migrations)
      prefixTemplates.push(
        `kitman_template_${digestSha256([prefixTemplates.at(-1) ?? '', migration.name, migration.sql], 'hex').slice(0, 32)}`
      )

    const template = prefixTemplates.at(-1)

    if (template === undefined) return undefined

    const savedTemplates = Effect.map(
      query(admin, `SELECT datname FROM pg_database WHERE datname LIKE 'kitman_template_%'`),
      result => new Set(result.rows.map((row: { readonly datname: string }) => row.datname))
    )

    /** Builds the template beside its name and renames it, so no other worker copies one whose migrations still run. */
    const build = Effect.gen(function* () {
      const saved = yield* savedTemplates

      if (saved.has(template)) return
      const base = prefixTemplates.findLastIndex(candidate => saved.has(candidate)) + 1
      const building = yield* uniqueDatabase('kitman_building')
      const buildingUrl = new URL(serverUrl)
      buildingUrl.pathname = `/${building}`

      yield* Effect.gen(function* () {
        yield* query(
          admin,
          `CREATE DATABASE "${building}"${base > 0 ? ` TEMPLATE "${prefixTemplates[base - 1]}"` : ''}`
        )
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* connect(buildingUrl.toString())

            for (const migration of migrations.slice(base)) yield* applyMigration(client, migration)
          })
        )
        // ponytail: saved copies are never dropped; each edit to a migration leaves one behind on the test server.
        yield* Effect.tryPromise(() =>
          admin
            .query(terminateSessionsSql(building))
            .then(() => admin.query(`ALTER DATABASE "${building}" RENAME TO "${template}"`))
        ).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 10 }), Effect.orDie)
      }).pipe(Effect.onError(() => renameToTrash(admin, building)))
    })

    if (!(yield* savedTemplates).has(template)) yield* withTemplateLock(admin, build)

    return template
  })

/**
 * Saves the template of every migration before any test runs: on a slow or shared server its build takes longer than a
 * test may, and every worker waits for it.
 */
export const saveLatestTemplate = Effect.gen(function* () {
  if (testPostgresUrl === undefined) return undefined

  return yield* savedTemplate(yield* connect(testPostgresUrl), testPostgresUrl, yield* migrationsOnDisk)
}).pipe(Effect.scoped)

const provisionDatabase = (databasePrefix: string, targetFor: (migrations: readonly MigrationOnDisk[]) => number) =>
  Effect.gen(function* () {
    if (testPostgresUrl === undefined) return yield* Effect.die('the test Postgres URL is not set')
    const migrations = yield* migrationsOnDisk
    const database = yield* uniqueDatabase(databasePrefix)
    const admin = yield* connect(testPostgresUrl)
    const url = new URL(testPostgresUrl)
    url.pathname = `/${database}`

    const apply = (client: pg.Client, name: string) => {
      const migration = migrations.find(candidate => candidate.name === name)

      return migration === undefined ? Effect.die(`no migration ${name}`) : applyMigration(client, migration)
    }

    const template = yield* savedTemplate(admin, testPostgresUrl, migrations.slice(0, targetFor(migrations)))

    yield* query(admin, `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    yield* query(admin, `CREATE DATABASE "${database}"${template === undefined ? '' : ` TEMPLATE "${template}"`}`)
    yield* Effect.addFinalizer(() => discard(admin, database))

    return { url: url.toString(), migrations, apply }
  })

/**
 * A fully migrated scratch database on the test server, cloned from the cached all-migrations template and renamed to
 * trash when the scope closes. Use when a suite takes table locks, installs triggers, or runs global sweepers that
 * would interfere with other suites sharing `testPostgresUrl`.
 */
export const scratchDatabaseUrl = (tag = 'test') =>
  Effect.map(
    provisionDatabase(`kitman_scratch_${safeTag(tag)}`, migrations => migrations.length),
    ({ url }) => url
  )

/** A `kitmanPgClientLayer` backed by an isolated, fully migrated scratch database on the test server. */
export const scratchDatabase = (tag = 'test', options: Omit<KitmanPgClientOptions, 'url'> = {}) =>
  Layer.unwrap(Effect.map(scratchDatabaseUrl(tag), url => kitmanPgClientLayer({ ...options, url: Redacted.make(url) })))

/**
 * A scratch database on the test server, migrated up to just before the migration named `before` and left as trash when
 * the layer is released, so a test can seed the shape that migration starts from and then apply it with `Migrations`.
 *
 * It is cloned from the saved copy of the longest prefix of those migrations it can find, the rest replayed on top, and
 * itself saved for the next layer, so every replay after the first applies only the migrations between two targets.
 */
export const databaseBefore = (before: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const { url, migrations, apply } = yield* provisionDatabase(
        `kitman_migration_${before.slice(0, 14)}`,
        all => all.filter(migration => migration.name < before).length
      )

      const client = yield* connect(url)

      return Layer.merge(
        Layer.succeed(Migrations)({
          apply: name =>
            Effect.gen(function* () {
              const notices: string[] = []

              const notice = (message: { readonly message?: string | undefined }) => {
                notices.push(message.message ?? '')
              }

              client.on('notice', notice)
              yield* apply(client, name).pipe(Effect.ensuring(Effect.sync(() => client.off('notice', notice))))

              return notices
            }),
          applyFrom: (name, before) =>
            Effect.forEach(
              migrations.filter(
                migration => migration.name >= name && (before === undefined || migration.name < before)
              ),
              migration => apply(client, migration.name),
              { discard: true }
            ),
          script: sql =>
            Effect.tryPromise({
              try: () => client.query(sql),
              catch: cause => new ScriptFailed({ cause })
            }).pipe(
              Effect.tapError(() => query(client, 'ROLLBACK')),
              Effect.asVoid
            )
        }),
        kitmanPgClientLayer({ url: Redacted.make(url) })
      )
    })
  )

import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fileURLToPath } from 'node:url'
import {
  createdTwice,
  generatedFor,
  keepCustomStatements,
  migrationHistoryProblems,
  migrationSql,
  migrationStatements,
  migrationTargetRef,
  readMigrationHistory,
  readSnapshotFiles,
  readTargetHistory,
  type MigrationNode,
  type TargetHistory
} from './migration-history'

const node = (folder: string, id: string, prevIds: readonly string[], version = '9'): MigrationNode => ({
  folder,
  id,
  prevIds,
  version
})

const base = node('20261101000000_base', 'a', ['00000000-0000-0000-0000-000000000000'])

const theirs = node('20261102000000_theirs', 'b', ['a'])

const target: TargetHistory = { folders: new Set([base.folder, theirs.folder]), newest: theirs }

describe('migrationHistoryProblems', () => {
  it('passes a branch whose migration builds on the target’s newest', () => {
    expect(migrationHistoryProblems([base, theirs, node('20261103000000_ours', 'c', ['b'])], target)).toEqual([])
  })

  it('passes a merge migration with two parents', () => {
    const left = node('20261103000000_left', 'c', ['b'])
    const right = node('20261103000001_right', 'd', ['b'])

    expect(
      migrationHistoryProblems([base, theirs, left, right, node('20261104000000_merge', 'e', ['d', 'c'])])
    ).toEqual([])
  })

  it('fails a branch whose migration was generated before the target’s landed', () => {
    const ours = node('20261103000000_ours', 'c', ['a'])

    const problems = migrationHistoryProblems([base, theirs, ours], target)

    expect(problems).toHaveLength(2)
    expect(problems[0]).toContain('20261103000000_ours, does not build on 20261102000000_theirs')
    expect(problems[1]).toContain('does not build on the target’s newest, 20261102000000_theirs')
    expect(problems[1]).toContain('db:rebase')
  })

  it('fails a branch that adds a migration but has not taken the target’s newest', () => {
    const ours = node('20261103000000_ours', 'c', ['a'])

    expect(migrationHistoryProblems([base, ours], target)).toEqual([
      expect.stringContaining('This branch adds 20261103000000_ours')
    ])
  })

  it('passes a branch that adds no migration, however far behind it is', () => {
    expect(migrationHistoryProblems([base], target)).toEqual([])
  })

  it('leaves a fork already on the target to the target, for a branch that adds no migration', () => {
    const other = node('20261102000001_other', 'c', ['a'])

    expect(
      migrationHistoryProblems([base, theirs, other], {
        folders: new Set([base.folder, theirs.folder, other.folder]),
        newest: other
      })
    ).toEqual([])
    expect(migrationHistoryProblems([base, theirs, other])).toEqual([
      expect.stringContaining('20261102000001_other, does not build on 20261102000000_theirs')
    ])
  })

  it('fails a snapshot in an older format', () => {
    expect(migrationHistoryProblems([base, node('20261102000000_old', 'b', ['a'], '8')])).toEqual([
      expect.stringContaining('20261102000000_old/snapshot.json is format 8, not 9')
    ])
  })
})

const drizzle = fileURLToPath(new URL('../drizzle', import.meta.url))

// What drizzle-kit generates for `taskAssets.uploadExpiresAt`, a `.notNull()` column without a default.
const addNotNull = 'ALTER TABLE "task_assets" ADD COLUMN "upload_expires_at" timestamp NOT NULL;'

describe('generatedFor', () => {
  it.effect('gives what drizzle-kit generated for a migration a person edited into a backfill', () =>
    Effect.gen(function* () {
      const folder = '20261027160022_task_asset_upload_expiry'

      expect(yield* generatedFor(yield* readSnapshotFiles(drizzle), [folder])).toEqual([addNotNull])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('gives a multi-line CREATE TABLE exactly as the committed migration has it', () =>
    Effect.gen(function* () {
      const folder = '20261107174421_hold_a_harness_that_cannot_run'
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const committed = migrationStatements(yield* fs.readFileString(path.join(drizzle, folder, 'migration.sql')))

      expect(yield* generatedFor(yield* readSnapshotFiles(drizzle), [folder])).toEqual(committed)
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('keepCustomStatements', () => {
  // 20261027160022_task_asset_upload_expiry as committed: drizzle-kit's statement split around a backfill.
  const committedBackfill = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return migrationStatements(
      yield* fs.readFileString(path.join(drizzle, '20261027160022_task_asset_upload_expiry', 'migration.sql'))
    )
  }).pipe(Effect.provide(BunServices.layer))

  it.effect('keeps a column split around a backfill in place of the statement drizzle-kit generates again', () =>
    Effect.gen(function* () {
      const backfill = yield* committedBackfill

      const kept = keepCustomStatements({
        previous: backfill,
        generatedBefore: [addNotNull],
        regenerated: [addNotNull]
      })

      expect(backfill).toHaveLength(3)
      expect(kept).toEqual({ custom: backfill, stale: [], statements: backfill })
      expect(createdTwice(kept.statements)).toEqual([])
    })
  )

  it('puts a hand-written statement back after the generated one it followed', () => {
    const create = 'CREATE TABLE "t" ("id" text PRIMARY KEY);'
    const index = 'CREATE INDEX "t_idx" ON "t" ("id");'
    const seed = 'INSERT INTO "t" ("id") VALUES (\'a\');'

    expect(
      keepCustomStatements({
        previous: [create, seed, index],
        generatedBefore: [create, index],
        regenerated: [index, create]
      })
    ).toEqual({ custom: [seed], stale: [], statements: [index, create, seed] })
  })

  it('keeps a statement that came before every generated one at the start', () => {
    expect(
      keepCustomStatements({
        previous: ['CREATE EXTENSION x;', 'CREATE TABLE "t" ();'],
        generatedBefore: ['CREATE TABLE "t" ();'],
        regenerated: ['CREATE TABLE "t" ();']
      })
    ).toEqual({
      custom: ['CREATE EXTENSION x;'],
      stale: [],
      statements: ['CREATE EXTENSION x;', 'CREATE TABLE "t" ();']
    })
  })

  it('leaves out a generated statement the author deleted', () => {
    const add = 'ALTER TABLE "t" ADD COLUMN "c" integer;'
    const drop = 'DROP INDEX "t_old_idx";'

    expect(keepCustomStatements({ previous: [add], generatedBefore: [add, drop], regenerated: [add, drop] })).toEqual({
      custom: [],
      stale: [],
      statements: [add]
    })
  })

  it.effect('names an edited statement drizzle-kit no longer generates, as when the target made the column', () =>
    Effect.gen(function* () {
      const previous = yield* committedBackfill

      expect(keepCustomStatements({ previous, generatedBefore: [addNotNull], regenerated: [] }).stale).toEqual([
        addNotNull
      ])
    })
  )

  it('keeps a comment the author put on a generated statement', () => {
    const add = 'ALTER TABLE "t" ADD COLUMN "c" text;'
    const commented = `-- Why c exists.\n${add}`

    expect(keepCustomStatements({ previous: [commented], generatedBefore: [add], regenerated: [add] })).toEqual({
      custom: [],
      stale: [],
      statements: [commented]
    })
  })

  it('round-trips drizzle-kit’s statement breakpoints', () => {
    const sql = 'ALTER TABLE "t" ADD COLUMN "c" integer;--> statement-breakpoint\nUPDATE "t"\nSET "c" = 1;'

    expect(migrationStatements(migrationSql(migrationStatements(sql)))).toEqual([
      'ALTER TABLE "t" ADD COLUMN "c" integer;',
      'UPDATE "t"\nSET "c" = 1;'
    ])
  })
})

describe('createdTwice', () => {
  it('names a column a kept statement and a regenerated one both add', () => {
    expect(
      createdTwice([
        'ALTER TABLE "t" ADD COLUMN "c" text;',
        '-- Backfill.\nUPDATE "t" SET "c" = \'x\';',
        'ALTER TABLE "t" ALTER COLUMN "c" SET NOT NULL;',
        'ALTER TABLE "t" ADD COLUMN "c" text NOT NULL;',
        'CREATE INDEX "t_c_idx" ON "t" ("c");',
        'ALTER TABLE "u" ADD COLUMN "c" text;'
      ])
    ).toEqual(['"t"."c"'])
  })
})

describe('readTargetHistory', () => {
  // A repository whose newest migration folder is hand-written SQL with no snapshot.
  const withTarget = <A, E, R>(use: (repo: string) => Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const repo = yield* fs.makeTempDirectoryScoped()

      const git = (...args: string[]) =>
        spawner.string(ChildProcess.make('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo }))

      yield* fs.makeDirectory(path.join(repo, '20261101000000_base'))
      yield* fs.makeDirectory(path.join(repo, '20261102000000_by_hand'))
      yield* fs.writeFileString(
        path.join(repo, '20261101000000_base', 'snapshot.json'),
        '{ "id": "a", "prevIds": [], "version": "9" }'
      )
      yield* fs.writeFileString(path.join(repo, '20261102000000_by_hand', 'migration.sql'), 'UPDATE "t" SET "c" = 1;')
      yield* git('init', '--quiet')
      yield* git('add', '.')
      yield* git('commit', '--quiet', '-m', 'migrations')

      return yield* use(repo)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

  it.effect('takes the newest folder that has a snapshot as the target’s newest', () =>
    withTarget(repo =>
      Effect.map(readTargetHistory(repo, 'HEAD'), history => {
        expect([...history.folders]).toEqual(['20261101000000_base', '20261102000000_by_hand'])
        expect(history.newest).toMatchObject({ folder: '20261101000000_base', id: 'a' })
      })
    )
  )

  it.effect('fails, naming MIGRATION_TARGET, when the ref does not resolve', () =>
    withTarget(repo =>
      Effect.map(Effect.flip(readTargetHistory(repo, 'origin/does-not-exist')), error => {
        expect(error.message).toContain('MIGRATION_TARGET')
      })
    )
  )
})

describe('migrationTargetRef', () => {
  it('compares with origin/HEAD when MIGRATION_TARGET is unset, and with nothing when it is none', () => {
    expect(migrationTargetRef(undefined)).toBe('origin/HEAD')
    expect(migrationTargetRef('none')).toBeUndefined()
    expect(migrationTargetRef('origin/master')).toBe('origin/master')
  })
})

describe('this repository’s migrations', () => {
  it.effect('build on one another and on the target branch’s newest, in the current snapshot format', () =>
    Effect.gen(function* () {
      const nodes = yield* readMigrationHistory(drizzle)
      const configured = yield* Config.option(Config.String('MIGRATION_TARGET'))
      const ref = migrationTargetRef(Option.getOrUndefined(configured))

      const targetHistory = ref === undefined ? undefined : yield* readTargetHistory(drizzle, ref)

      expect(nodes.length).toBeGreaterThan(0)
      expect(migrationHistoryProblems(nodes, targetHistory)).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )
})

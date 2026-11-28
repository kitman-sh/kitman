import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Config from 'effect/Config'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  createdTwice,
  generatedFor,
  keepCustomStatements,
  migrationHistoryProblems,
  migrationSql,
  migrationStatements,
  readMigrationHistory,
  readSnapshotFiles,
  readTargetHistory
} from './migration-history'

class RebaseError extends Data.TaggedError('RebaseError')<{ readonly message: string }> {}

const usage =
  'Usage: bun --filter @kitman/db db:rebase [--target <ref>] [-- <drizzle-kit generate flags, such as --hints>]'

const parseArgs = (args: readonly string[]) => {
  const split = args.indexOf('--')
  const own = split === -1 ? args : args.slice(0, split)
  const forwarded = split === -1 ? [] : args.slice(split + 1)
  const at = own.indexOf('--target')

  return { target: at === -1 ? 'origin/HEAD' : own[at + 1], forwarded }
}

/**
 * Regenerates this branch's own migrations on top of the target branch's, after the target was merged in: it deletes
 * the migration folders the target does not have, runs `drizzle-kit generate` once under the newest one's name, and
 * puts back each statement drizzle-kit had not generated for them, such as a backfill, after the statement it followed.
 */
const rebase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  const { target: ref, forwarded } = parseArgs(process.argv.slice(2))

  if (ref === undefined) return yield* new RebaseError({ message: usage })

  const packageDir = path.resolve(import.meta.dirname, '..')
  const out = path.join(packageDir, 'drizzle')

  const target = yield* readTargetHistory(out, ref).pipe(
    Effect.mapError(unreadable => new RebaseError({ message: `${unreadable.message}\n${usage}` }))
  )

  const before = yield* readMigrationHistory(out)
  const local = new Set(yield* fs.readDirectory(out))
  const missing = [...target.folders].filter(folder => !local.has(folder))

  if (missing.length > 0)
    return yield* new RebaseError({
      message: `This branch does not have ${ref}'s migrations ${missing.join(', ')}. Merge ${ref} in first.`
    })

  if (migrationHistoryProblems(before, target).length === 0) {
    yield* Effect.logInfo(`The migrations already build on ${ref}; nothing to regenerate.`)

    return
  }

  const own = before.filter(node => !target.folders.has(node.folder)).map(node => node.folder)
  const newestOwn = own.at(-1)

  if (newestOwn === undefined)
    return yield* new RebaseError({
      message: `This branch adds no migration, so there is nothing to regenerate:\n${migrationHistoryProblems(before, target).join('\n')}`
    })

  const saved = yield* Effect.forEach(own, folder =>
    Effect.flatMap(fs.readDirectory(path.join(out, folder)), files =>
      Effect.forEach(files, file =>
        Effect.map(fs.readFileString(path.join(out, folder, file)), text => ({ folder, file, text }))
      )
    )
  ).pipe(Effect.map(files => files.flat()))

  const previous = saved.flatMap(file => (file.file === 'migration.sql' ? migrationStatements(file.text) : []))

  const generatedBefore = yield* generatedFor(yield* readSnapshotFiles(out), own).pipe(
    Effect.tapError(cause =>
      Effect.logWarning(
        `Could not work out what drizzle-kit generated for ${own.join(', ')} (${String(cause.cause)}); every statement drizzle-kit does not generate again counts as hand-written.`
      )
    ),
    Effect.option
  )

  const name = newestOwn.replace(/^\d+_/, '')

  // drizzle.config.ts asks for it, though generate never connects.
  const postgresUrl = yield* Config.String('POSTGRES_URL').pipe(
    Config.withDefault('postgres://unused@localhost/unused')
  )

  const fresh: string[] = []

  const readSql = (folder: string) => fs.readFileString(path.join(out, folder, 'migration.sql'))

  const restore = Effect.gen(function* () {
    yield* Effect.forEach(fresh, folder => fs.remove(path.join(out, folder), { recursive: true }))
    yield* Effect.forEach(saved, file =>
      Effect.andThen(fs.makeDirectory(path.join(out, file.folder), { recursive: true }), () =>
        fs.writeFileString(path.join(out, file.folder, file.file), file.text)
      )
    )
  }).pipe(Effect.ignore, Effect.uninterruptible)

  const generate = (flags: readonly string[]) =>
    Effect.gen(function* () {
      const exitCode = yield* spawner.exitCode(
        ChildProcess.make(
          'bun',
          ['--bun', 'drizzle-kit', 'generate', '--config', 'drizzle.config.ts', '--name', name, ...flags, ...forwarded],
          {
            cwd: packageDir,
            env: { POSTGRES_URL: postgresUrl },
            extendEnv: true,
            stdin: 'inherit',
            stdout: 'inherit',
            stderr: 'inherit'
          }
        )
      )

      if (exitCode !== 0)
        return yield* new RebaseError({
          message: `drizzle-kit generate exited with ${exitCode}. If it asked about a rename, pass its answer after \`--\` as --hints.`
        })

      const after = yield* fs.readDirectory(out)

      fresh.push(...after.filter(folder => !local.has(folder) && !fresh.includes(folder)))
    })

  const regenerate = Effect.gen(function* () {
    yield* Effect.forEach(own, folder => fs.remove(path.join(out, folder), { recursive: true }))

    yield* generate([])

    const generated = fresh[0]
    const regenerated = generated === undefined ? [] : migrationStatements(yield* readSql(generated))

    const kept = keepCustomStatements({
      previous,
      generatedBefore: Option.getOrElse(generatedBefore, () =>
        previous.filter(statement => regenerated.includes(statement))
      ),
      regenerated
    })

    if (kept.stale.length > 0)
      return yield* new RebaseError({
        message: `drizzle-kit no longer generates these statements, which this branch had edited or removed, so the target may already make them. Settle the migration by hand:\n${kept.stale.join('\n\n')}`
      })

    const twice = createdTwice(kept.statements)

    if (twice.length > 0)
      return yield* new RebaseError({
        message: `The regenerated migration would create ${twice.join(', ')} twice, once in a statement kept from this branch's migration and once in one drizzle-kit generated. Settle the migration by hand.`
      })

    if (kept.statements.length === 0) {
      yield* Effect.logInfo(`${ref} already makes this branch's schema changes; no migration is left to add.`)

      return
    }

    if (generated === undefined) yield* generate(['--custom'])

    const folder = fresh[0]

    if (folder === undefined) return yield* new RebaseError({ message: 'drizzle-kit generate wrote no migration.' })

    yield* fs.writeFileString(path.join(out, folder, 'migration.sql'), migrationSql(kept.statements))

    const problems = migrationHistoryProblems(yield* readMigrationHistory(out), target)

    if (problems.length > 0) return yield* new RebaseError({ message: problems.join('\n') })

    yield* Effect.logInfo(
      [
        `Regenerated ${own.join(', ')} as ${folder} on top of ${target.newest?.folder ?? ref}.`,
        kept.custom.length === 0
          ? 'It had no statements of its own to keep.'
          : `Kept these statements drizzle-kit did not generate; check each still belongs:\n${kept.custom.join('\n\n')}`
      ].join('\n')
    )
  })

  yield* regenerate.pipe(Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : restore)))
})

BunRuntime.runMain(rebase.pipe(Effect.provide(BunServices.layer)))

import { generateMigration, reconstruct } from 'drizzle-kit/api-postgres'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** The snapshot format the pinned drizzle-kit writes; it refuses to generate over an older one. */
export const currentSnapshotVersion = '9'

const Snapshot = Schema.Struct({
  id: Schema.String,
  prevIds: Schema.Array(Schema.String),
  version: Schema.String
})

/** One migration folder's snapshot: where it sits in drizzle's chain of migrations. */
export type MigrationNode = typeof Snapshot.Type & { readonly folder: string }

/** The target branch's migrations: its folder names and its newest snapshot. */
export type TargetHistory = { readonly folders: ReadonlySet<string>; readonly newest: MigrationNode | undefined }

const decodeSnapshot = Schema.decodeUnknownEffect(Schema.fromJsonString(Snapshot))

const byFolder = (a: MigrationNode, b: MigrationNode) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0)

const ancestorsOf = (nodes: readonly MigrationNode[], start: MigrationNode) => {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const seen = new Set<string>()
  const stack = [start.id]

  for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
    if (seen.has(id)) continue

    seen.add(id)
    stack.push(...(byId.get(id)?.prevIds ?? []))
  }

  return seen
}

const fix =
  'Merge the target branch in, then run `bun run db:rebase -- --target origin/<target>` to regenerate this branch’s migration.'

/**
 * What is wrong with a branch's migration chain, as lines a person can act on; empty when nothing is. The newest
 * migration must build on every other one, so the next `db:generate` diffs against the whole schema, and on the
 * target's newest one. Both apply only when the branch adds a migration, or when there is no `target` to compare with.
 */
export const migrationHistoryProblems = (nodes: readonly MigrationNode[], target?: TargetHistory) => {
  const problems: string[] = []

  for (const node of nodes)
    if (node.version !== currentSnapshotVersion)
      problems.push(
        `${node.folder}/snapshot.json is format ${node.version}, not ${currentSnapshotVersion}, so drizzle-kit refuses to generate. Run \`bunx drizzle-kit up --config drizzle.config.ts\` in packages/db and commit the result.`
      )

  const sorted = [...nodes].sort(byFolder)
  const newest = sorted.at(-1)

  if (newest === undefined) return problems

  const reached = ancestorsOf(nodes, newest)
  const own = target === undefined ? sorted : sorted.filter(node => !target.folders.has(node.folder))
  const behind = sorted.filter(node => !reached.has(node.id)).map(node => node.folder)

  // A fork already on the target is the target's to repair; a branch that adds nothing cannot regenerate it.
  if (behind.length > 0 && own.length > 0)
    problems.push(
      `The newest migration, ${newest.folder}, does not build on ${behind.join(', ')}, so the next db:generate diffs against a schema without them. ${fix}`
    )

  if (target?.newest !== undefined && own.length > 0 && !reached.has(target.newest.id))
    problems.push(
      `This branch adds ${own.map(node => node.folder).join(', ')}, but its newest migration, ${newest.folder}, does not build on the target’s newest, ${target.newest.folder}. ${fix}`
    )

  return problems
}

/** Reads every snapshot under `folder`, drizzle's `out` directory. Folders with no snapshot are outside the chain. */
export const readMigrationHistory = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const entries = yield* fs.readDirectory(folder)

    const nodes = yield* Effect.forEach(entries, entry => {
      const file = path.join(folder, entry, 'snapshot.json')

      return Effect.flatMap(fs.exists(file), exists =>
        exists
          ? Effect.flatMap(fs.readFileString(file), text =>
              Effect.map(decodeSnapshot(text), snapshot => [{ ...snapshot, folder: entry }])
            )
          : Effect.succeed([])
      )
    })

    return nodes.flat().sort(byFolder)
  })

const git = (cwd: string, args: readonly string[]) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(ChildProcess.make('git', [...args], { cwd }))
  )

/** The ref `MIGRATION_TARGET` names: `origin/HEAD` when unset, and none for `none`, which skips comparing with a target. */
export const migrationTargetRef = (value: string | undefined) =>
  value === undefined ? 'origin/HEAD' : value === 'none' ? undefined : value

class TargetUnreadable extends Data.TaggedError('TargetUnreadable')<{ readonly message: string }> {}

/** The migrations at `ref`, read through git from the `folder` directory of the checkout it runs in. */
export const readTargetHistory = (folder: string, ref: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

    // `string` succeeds whatever git exits with, so an unknown ref would read as a target with no migrations.
    const resolves = yield* spawner.exitCode(
      ChildProcess.make('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: folder })
    )

    if (resolves !== 0) return yield* Effect.fail(`${ref} does not resolve`)

    const listing = yield* git(folder, ['ls-tree', '-r', '--name-only', ref, '--', '.'])
    const files = listing.split('\n').filter(name => name.length > 0)
    const folders = new Set(files.map(file => file.split('/')[0] ?? file))

    const newestFolder = files
      .filter(file => file.endsWith('/snapshot.json'))
      .map(file => file.slice(0, -'/snapshot.json'.length))
      .sort()
      .at(-1)

    if (newestFolder === undefined) return { folders, newest: undefined } satisfies TargetHistory

    const snapshot = yield* Effect.flatMap(
      git(folder, ['show', `${ref}:./${newestFolder}/snapshot.json`]),
      decodeSnapshot
    )

    return { folders, newest: { ...snapshot, folder: newestFolder } } satisfies TargetHistory
  }).pipe(
    Effect.mapError(
      cause =>
        new TargetUnreadable({
          message: `Cannot read the migrations at ${ref} through git (${String(cause)}). Fetch it, or name the target branch's ref in MIGRATION_TARGET; set MIGRATION_TARGET=none to skip comparing with a target.`
        })
    )
  )

/** A snapshot as drizzle-kit reads it: an id, its parents and the changes it made. */
export type DiffSnapshot = { readonly id: string; readonly prevIds: readonly string[] }

/** Every snapshot under `folder`, keyed by its migration folder, as drizzle-kit's API takes them. */
export const readSnapshotFiles = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    const entries = yield* Effect.forEach(yield* readMigrationHistory(folder), node =>
      Effect.map(
        fs.readFileString(path.join(folder, node.folder, 'snapshot.json')),
        text => [node.folder, text] as const
      )
    )

    // SAFETY: readMigrationHistory decoded each of these files as a snapshot with an id and prevIds.
    return Object.fromEntries(entries.map(([name, text]) => [name, JSON.parse(text)])) as Record<string, DiffSnapshot>
  })

class DrizzleKitFailed extends Data.TaggedError('DrizzleKitFailed')<{ readonly cause: unknown }> {}

const drizzleKit = <A>(call: () => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: cause => new DrizzleKitFailed({ cause }) })

/** What drizzle-kit generated for each of `own`'s migrations, from the snapshots in `files` keyed by folder. */
export const generatedFor = (files: Readonly<Record<string, DiffSnapshot>>, own: readonly string[]) =>
  Effect.forEach(own, folder =>
    Effect.gen(function* () {
      const snapshot = files[folder]

      if (snapshot === undefined) return []

      // An empty migration on the same parents gives the schema the migration was generated on.
      const id = `parents-of-${snapshot.id}`

      const parents = {
        type: 'diff',
        version: '9',
        dialect: 'postgres',
        id,
        prevIds: snapshot.prevIds,
        footprints: [],
        deltas: []
      }

      const before = yield* drizzleKit(() => reconstruct({ ...files, [`${folder}~parents`]: parents }, id))
      const after = yield* drizzleKit(() => reconstruct(files, snapshot.id))

      return yield* drizzleKit(() => generateMigration(before, after))
    })
  ).pipe(Effect.map(statements => statements.flat().map(statement => statement.trim())))

const breakpoint = '--> statement-breakpoint'

/** A migration.sql's statements, as drizzle-kit separates them. */
export const migrationStatements = (sql: string) =>
  sql
    .split(breakpoint)
    .map(statement => statement.trim())
    .filter(statement => statement.length > 0)

/** Statements joined as drizzle-kit writes them. */
export const migrationSql = (statements: readonly string[]) => statements.join(`${breakpoint}\n`)

const strippedOfComments = (statement: string) =>
  statement
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n')
    .trim()

/**
 * Merges the branch's previous migration into what drizzle-kit regenerated on the target. `generatedBefore` is what
 * drizzle-kit generated for the previous migration, so a previous statement outside it was written by hand: it is kept,
 * after the regenerated statement it followed. A generated statement the author edited or deleted is left out of the
 * regenerated ones, so a column split into ADD, backfill and SET NOT NULL is not added a second time. `stale` lists
 * edited statements drizzle-kit no longer generates, which a person has to settle.
 */
export const keepCustomStatements = (input: {
  readonly previous: readonly string[]
  readonly generatedBefore: readonly string[]
  readonly regenerated: readonly string[]
}) => {
  const generatedBefore = new Set(input.generatedBefore.map(strippedOfComments))
  // A generated statement the author only commented is unedited; the commented text is what goes back.
  const written = new Map(input.previous.map(statement => [strippedOfComments(statement), statement]))
  const edited = new Set([...generatedBefore].filter(statement => !written.has(statement)))
  const regeneratedAll = input.regenerated.map(strippedOfComments)
  const regenerated = regeneratedAll.filter(statement => !edited.has(statement))
  const kept = new Set(regenerated)
  const after = new Map<string | undefined, string[]>()
  let anchor: string | undefined

  for (const statement of input.previous) {
    const key = strippedOfComments(statement)

    if (generatedBefore.has(key)) {
      if (kept.has(key)) anchor = key
      continue
    }

    after.set(anchor, [...(after.get(anchor) ?? []), statement])
  }

  const statements = [
    ...(after.get(undefined) ?? []),
    ...regenerated.flatMap(statement => [written.get(statement) ?? statement, ...(after.get(statement) ?? [])])
  ]

  return {
    custom: [...after.values()].flat(),
    stale: [...edited].filter(statement => !regeneratedAll.includes(statement)),
    statements
  }
}

const definitions: readonly RegExp[] = [
  /^ALTER TABLE\s+("[^"]+"(?:\."[^"]+")?)\s+ADD COLUMN\s+(?:IF NOT EXISTS\s+)?("[^"]+")/i,
  /^CREATE TABLE\s+(?:IF NOT EXISTS\s+)?("[^"]+"(?:\."[^"]+")?)/i,
  /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF NOT EXISTS\s+)?("[^"]+")/i,
  /^ALTER TABLE\s+("[^"]+"(?:\."[^"]+")?)\s+ADD CONSTRAINT\s+("[^"]+")/i,
  /^CREATE TYPE\s+("[^"]+"(?:\."[^"]+")?)/i
]

/** The objects, such as columns and indexes, that more than one of `statements` creates; Postgres refuses the second. */
export const createdTwice = (statements: readonly string[]) => {
  const seen = new Set<string>()
  const twice = new Set<string>()

  for (const statement of statements) {
    const text = strippedOfComments(statement)

    for (const [kind, pattern] of definitions.entries()) {
      const name = pattern.exec(text)?.slice(1).join('.')

      if (name === undefined) continue

      if (seen.has(`${kind} ${name}`)) twice.add(name)
      seen.add(`${kind} ${name}`)
    }
  }

  return [...twice]
}
